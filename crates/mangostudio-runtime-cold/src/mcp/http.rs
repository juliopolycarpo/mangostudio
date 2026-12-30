//! The HTTP half of the runtime → MCP server boundary.
//!
//! [`McpHttp`] implements the SDK's streamable-HTTP client trait over a project-configured
//! `reqwest` client, so this module — not the SDK — decides three things:
//!
//! - **TLS**: an `aws-lc-rs` rustls config with the webpki root store, the same policy
//!   `mango-protocol`'s WebSocket dialler uses; never a process-default provider.
//! - **Status**: a failed pre-session POST (the `initialize`) always surfaces as
//!   [`HttpError::Status`], which is what the legacy HTTP+SSE fallback keys on, exactly as the
//!   TypeScript SDK's `StreamableHTTPError` does.
//! - **Headers**: the row's secret headers go to the row's URL on every request, as the
//!   TypeScript host sends them. This boundary has no loopback rule of its own: whether a secret
//!   may leave the hub at all is decided hub-side before `mcp.connect`, and redirects follow the
//!   same rules `fetch` does (at most 20 hops; credentials are dropped on a cross-host hop).
//!   Proxies come from the standard `HTTP(S)_PROXY`/`NO_PROXY` variables, as Bun's `fetch`
//!   honours them.

use std::borrow::Cow;
use std::collections::{BTreeMap, HashMap};
use std::pin::Pin;
use std::sync::{Arc, OnceLock};
use std::task::{Context, Poll};

use bytes::Bytes;
use futures_util::stream::{BoxStream, Stream, StreamExt};
use http::{HeaderName, HeaderValue};
use rmcp::model::{ClientJsonRpcMessage, JsonRpcMessage, ServerJsonRpcMessage};
use rmcp::service::ClientInitializeError;
use rmcp::transport::common::http_header::{
    EVENT_STREAM_MIME_TYPE, HEADER_LAST_EVENT_ID, HEADER_SESSION_ID, JSON_MIME_TYPE,
};
use rmcp::transport::streamable_http_client::{
    SseError, StreamableHttpClient, StreamableHttpError, StreamableHttpPostResponse,
};
use sse_stream::{Sse, SseStream};

use super::elicitation_order::SchemaOrder;

/// Largest single SSE event accepted from a server (the SDK's own default bound).
pub(crate) const MAX_SSE_EVENT_BYTES: usize = 16 * 1024 * 1024;
/// Largest buffered JSON response, matching the single-event SSE budget.
const MAX_JSON_BODY_BYTES: usize = MAX_SSE_EVENT_BYTES;
/// Error pages are diagnostics, not MCP payloads.
pub(crate) const MAX_ERROR_BODY_BYTES: usize = 64 * 1024;
/// Redirect hops followed, matching the Fetch standard's limit.
const MAX_REDIRECTS: usize = 20;
/// Header names the transport owns; a row header with one of these names is not sent, just as
/// the TypeScript SDK's own protocol headers override a caller's.
const PROTOCOL_HEADERS: [&str; 4] = ["accept", "content-type", "mcp-session-id", "last-event-id"];

/// Why an HTTP exchange failed below the MCP layer.
#[derive(Debug)]
pub(crate) enum HttpError {
    /// The server answered with a non-success status.
    Status { status: u16, body: String },
    /// The request could not be sent or its response could not be read.
    Request(reqwest::Error),
    /// A non-streaming response exceeded its byte budget.
    BodyTooLarge(usize),
}

impl std::fmt::Display for HttpError {
    fn fmt(&self, formatter: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            Self::Status { status, body } if body.is_empty() => write!(formatter, "HTTP {status}"),
            Self::Status { status, body } => write!(formatter, "HTTP {status}: {body}"),
            Self::Request(error) => write!(formatter, "{error}"),
            Self::BodyTooLarge(max) => write!(
                formatter,
                "HTTP response body exceeded {max} bytes; expected a smaller response"
            ),
        }
    }
}

impl std::error::Error for HttpError {}

impl From<reqwest::Error> for HttpError {
    fn from(error: reqwest::Error) -> Self {
        Self::Request(error)
    }
}

type HttpResult<T> = Result<T, StreamableHttpError<HttpError>>;

/// The shared HTTP client both MCP HTTP transports use.
///
/// # Example
/// ```ignore
/// let client = http_client()?;
/// let response = client.get(url).send().await?;
/// ```
pub(crate) fn http_client() -> Result<reqwest::Client, String> {
    static CLIENT: OnceLock<Result<reqwest::Client, String>> = OnceLock::new();
    CLIENT.get_or_init(new_http_client).clone()
}

/// Builds an independent HTTP client with the shared MCP TLS, proxy, and redirect policy.
///
/// # Example
/// ```ignore
/// let stream_client = new_http_client()?;
/// let response = stream_client.get(url).send().await?;
/// ```
pub(crate) fn new_http_client() -> Result<reqwest::Client, String> {
    reqwest::Client::builder()
        .tls_backend_preconfigured(tls_client_config()?)
        .redirect(reqwest::redirect::Policy::limited(MAX_REDIRECTS))
        .build()
        .map_err(|error| format!("the MCP HTTP client could not be built: {error}"))
}

/// The rustls configuration every MCP HTTP client dials with.
fn tls_client_config() -> Result<rustls::ClientConfig, String> {
    let roots = rustls::RootCertStore {
        roots: webpki_roots::TLS_SERVER_ROOTS.to_vec(),
    };
    // Named rather than installed as the process default, so this module never decides the
    // provider for anything else linked into the binary.
    let provider = Arc::new(rustls::crypto::aws_lc_rs::default_provider());
    Ok(rustls::ClientConfig::builder_with_provider(provider)
        .with_safe_default_protocol_versions()
        .map_err(|error| format!("the TLS provider refused the protocol versions: {error}"))?
        .with_root_certificates(roots)
        .with_no_client_auth())
}

/// Parses a row's URL, accepting only `http` and `https`.
///
/// # Example
/// ```ignore
/// assert!(endpoint_url("ftp://example.test/").is_err());
/// ```
pub(crate) fn endpoint_url(raw: &str) -> Result<reqwest::Url, String> {
    let url = reqwest::Url::parse(raw)
        .map_err(|error| format!("URL \"{raw}\" is not a valid URL ({error}); expected an absolute http:// or https:// URL"))?;
    match url.scheme() {
        "http" | "https" => Ok(url),
        other => Err(format!(
            "URL scheme \"{other}\" is not supported; expected an http:// or https:// URL"
        )),
    }
}

/// The address for an error message, without its credentials, its query and its fragment: a query
/// can hold the server's key.
///
/// # Example
/// ```ignore
/// let url = endpoint_url("https://ada:pw@mcp.test/sse?key=x")?;
/// assert_eq!(shown_address(&url), "https://mcp.test/sse");
/// ```
pub(crate) fn shown_address(url: &reqwest::Url) -> String {
    let mut shown = url.clone();
    // Both refuse only a URL without a host, which has no credentials either.
    let _ = shown.set_username("");
    let _ = shown.set_password(None);
    shown.set_query(None);
    shown.set_fragment(None);
    shown.into()
}

/// Converts the row's secret headers for the wire. A refusal names the header, never its value.
///
/// # Example
/// ```ignore
/// let headers = header_map(&BTreeMap::from([("Authorization".into(), "Bearer t".into())]))?;
/// ```
pub(crate) fn header_map(
    headers: &BTreeMap<String, String>,
) -> Result<HashMap<HeaderName, HeaderValue>, String> {
    let mut map = HashMap::with_capacity(headers.len());
    for (name, value) in headers {
        let header = HeaderName::from_bytes(name.as_bytes()).map_err(|_| {
            format!(
                "header name \"{name}\" is not a valid HTTP header name; expected an RFC 9110 token"
            )
        })?;
        if PROTOCOL_HEADERS.contains(&header.as_str()) {
            continue;
        }
        let mut value = HeaderValue::from_str(value).map_err(|_| {
            format!(
                "header \"{name}\" has a value that is not a valid HTTP header value; expected \
                 visible ASCII without line breaks"
            )
        })?;
        value.set_sensitive(true);
        map.insert(header, value);
    }
    Ok(map)
}

/// Whether a failed streamable-HTTP connect should retry over legacy HTTP+SSE.
///
/// The MCP backwards-compatibility recipe, as the TypeScript host applies it: a modern client
/// detects an SSE-only server by its `initialize` POST failing with a 4xx status. Transport
/// failures (refused connections, TLS errors) and 5xx answers do not fall back.
pub(crate) fn should_fall_back_to_sse(error: &ClientInitializeError) -> bool {
    let ClientInitializeError::TransportError { error, .. } = error else {
        return false;
    };
    matches!(
        error.error.downcast_ref::<StreamableHttpError<HttpError>>(),
        Some(StreamableHttpError::Client(HttpError::Status { status, .. })) if (400..500).contains(status)
    )
}

/// Whether a failed streamable-HTTP request says something about the request only.
///
/// `false` means the session cannot be used again: the server does not know it (404, or a 400 it
/// did not tie to the request), or the connection failed. A 2xx whose body is unusable and the
/// other error statuses (401, 429, 5xx) leave the session alone, so one refused request does not
/// cost a stateful server its state.
pub(crate) fn session_survives(error: &StreamableHttpError<HttpError>) -> bool {
    match error {
        StreamableHttpError::Client(HttpError::Status { status, .. }) => {
            !matches!(status, 400 | 404 | 410)
        }
        StreamableHttpError::Client(HttpError::BodyTooLarge(_))
        | StreamableHttpError::UnexpectedServerResponse(_)
        | StreamableHttpError::UnexpectedContentType(_)
        | StreamableHttpError::Deserialize(_) => true,
        _ => false,
    }
}

/// The SDK's streamable-HTTP client trait over the shared [`http_client`].
#[derive(Clone)]
pub(crate) struct McpHttp {
    client: reqwest::Client,
    order: Arc<SchemaOrder>,
}

impl McpHttp {
    /// `order` sees every JSON body and SSE event so elicitation field order survives the SDK.
    pub(crate) fn new(client: reqwest::Client, order: Arc<SchemaOrder>) -> Self {
        Self { client, order }
    }
}

impl McpHttp {
    /// The bounded event stream, with every event's data shown to the schema-order tap.
    fn observed(
        &self,
        response: reqwest::Response,
        max_event_bytes: usize,
    ) -> BoxStream<'static, Result<Sse, SseError>> {
        let order = Arc::clone(&self.order);
        bounded_sse(response, max_event_bytes)
            .inspect(move |event| {
                if let Ok(Sse {
                    data: Some(data), ..
                }) = event
                {
                    order.observe(data.as_bytes());
                }
            })
            .boxed()
    }
}

fn apply(
    mut request: reqwest::RequestBuilder,
    headers: HashMap<HeaderName, HeaderValue>,
    auth: Option<String>,
) -> reqwest::RequestBuilder {
    for (name, value) in headers {
        request = request.header(name, value);
    }
    if let Some(token) = auth {
        request = request.bearer_auth(token);
    }
    request
}

fn check_declared_length(length: Option<u64>, max: usize) -> Result<(), HttpError> {
    if length.is_some_and(|length| length > max as u64) {
        return Err(HttpError::BodyTooLarge(max));
    }
    Ok(())
}

/// Buffers at most `max` bytes, counting received chunks rather than trusting headers.
/// The response is dropped immediately on overflow, including for chunked/EOF framing.
async fn bounded_body(mut response: reqwest::Response, max: usize) -> Result<Vec<u8>, HttpError> {
    check_declared_length(response.content_length(), max)?;
    let mut body = Vec::new();
    while let Some(chunk) = response.chunk().await? {
        if chunk.len() > max - body.len() {
            return Err(HttpError::BodyTooLarge(max));
        }
        body.extend_from_slice(&chunk);
    }
    Ok(body)
}

/// Reads a bounded diagnostic while retaining the HTTP status at the call site.
/// In particular, overflow must not prevent a pre-session 4xx from selecting SSE.
pub(crate) async fn error_body(response: reqwest::Response) -> String {
    match bounded_body(response, MAX_ERROR_BODY_BYTES).await {
        Ok(bytes) => String::from_utf8_lossy(&bytes).into_owned(),
        Err(HttpError::BodyTooLarge(max)) => HttpError::BodyTooLarge(max).to_string(),
        Err(_) => String::new(),
    }
}

async fn status_error(response: reqwest::Response) -> StreamableHttpError<HttpError> {
    let status = response.status().as_u16();
    let body = error_body(response).await;
    StreamableHttpError::Client(HttpError::Status { status, body })
}

fn content_type(response: &reqwest::Response) -> Option<String> {
    response
        .headers()
        .get(reqwest::header::CONTENT_TYPE)
        .map(|value| String::from_utf8_lossy(value.as_bytes()).into_owned())
}

fn expects_no_reply(message: &ClientJsonRpcMessage) -> bool {
    matches!(
        message,
        JsonRpcMessage::Notification(_) | JsonRpcMessage::Response(_) | JsonRpcMessage::Error(_)
    )
}

/// Whether `reply` is an error that the SDK cannot match to `message`, which is a request.
///
/// A server that cannot tell which request failed answers with `id: null`, and the Python SDK
/// uses the fixed id `"server-error"`. The SDK drops both, and the request would then wait for
/// its whole timeout. A numeric id sent back as a string still matches, as it does in the SDK.
fn is_unmatched_error(message: &ClientJsonRpcMessage, reply: &ServerJsonRpcMessage) -> bool {
    let (JsonRpcMessage::Request(request), JsonRpcMessage::Error(error)) = (message, reply) else {
        return false;
    };
    error
        .id
        .as_ref()
        .is_none_or(|id| id.to_string() != request.id.to_string())
}

impl StreamableHttpClient for McpHttp {
    type Error = HttpError;

    async fn post_message(
        &self,
        uri: Arc<str>,
        message: ClientJsonRpcMessage,
        session_id: Option<Arc<str>>,
        auth_header: Option<String>,
        custom_headers: HashMap<HeaderName, HeaderValue>,
    ) -> HttpResult<StreamableHttpPostResponse> {
        self.post_message_with_max_sse_event_size(
            uri,
            message,
            session_id,
            auth_header,
            custom_headers,
            MAX_SSE_EVENT_BYTES,
        )
        .await
    }

    async fn post_message_with_max_sse_event_size(
        &self,
        uri: Arc<str>,
        message: ClientJsonRpcMessage,
        session_id: Option<Arc<str>>,
        auth_header: Option<String>,
        custom_headers: HashMap<HeaderName, HeaderValue>,
        max_sse_event_size: usize,
    ) -> HttpResult<StreamableHttpPostResponse> {
        let body = serde_json::to_vec(&message)?;
        let mut request = apply(self.client.post(uri.as_ref()), custom_headers, auth_header)
            .header(reqwest::header::CONTENT_TYPE, JSON_MIME_TYPE)
            .header(
                reqwest::header::ACCEPT,
                format!("{JSON_MIME_TYPE}, {EVENT_STREAM_MIME_TYPE}"),
            );
        let session_attached = session_id.is_some();
        if let Some(session) = session_id {
            request = request.header(HEADER_SESSION_ID, session.as_ref());
        }
        let response = request
            .body(body)
            .send()
            .await
            .map_err(|error| StreamableHttpError::Client(error.into()))?;
        let status = response.status();
        let session = response
            .headers()
            .get(HEADER_SESSION_ID)
            .and_then(|value| value.to_str().ok())
            .map(str::to_owned);
        if status == reqwest::StatusCode::ACCEPTED || status == reqwest::StatusCode::NO_CONTENT {
            return Ok(StreamableHttpPostResponse::Accepted);
        }
        if !status.is_success() {
            if !session_attached {
                // The TypeScript SDK throws `StreamableHTTPError(status)` for every failed POST;
                // before a session exists that status is what decides the SSE fallback.
                return Err(status_error(response).await);
            }
            if status == reqwest::StatusCode::NOT_FOUND {
                return Err(StreamableHttpError::SessionExpired);
            }
            let is_json =
                content_type(&response).is_some_and(|value| value.starts_with(JSON_MIME_TYPE));
            if !is_json {
                return Err(status_error(response).await);
            }
            let bytes = match bounded_body(response, MAX_ERROR_BODY_BYTES).await {
                Ok(bytes) => bytes,
                Err(error) => {
                    return Err(StreamableHttpError::Client(HttpError::Status {
                        status: status.as_u16(),
                        body: match error {
                            HttpError::BodyTooLarge(_) => error.to_string(),
                            _ => String::new(),
                        },
                    }));
                }
            };
            return match serde_json::from_slice::<ServerJsonRpcMessage>(&bytes) {
                Ok(error @ JsonRpcMessage::Error(_)) if !is_unmatched_error(&message, &error) => {
                    Ok(StreamableHttpPostResponse::Json(error, session))
                }
                _ => Err(StreamableHttpError::Client(HttpError::Status {
                    status: status.as_u16(),
                    body: String::from_utf8_lossy(&bytes).into_owned(),
                })),
            };
        }
        if expects_no_reply(&message) && response.content_length() == Some(0) {
            return Ok(StreamableHttpPostResponse::Accepted);
        }
        match content_type(&response) {
            Some(value) if value.starts_with(EVENT_STREAM_MIME_TYPE) => {
                Ok(StreamableHttpPostResponse::Sse(
                    self.observed(response, max_sse_event_size),
                    session,
                ))
            }
            Some(value) if value.starts_with(JSON_MIME_TYPE) => {
                let bytes = bounded_body(response, MAX_JSON_BODY_BYTES)
                    .await
                    .map_err(StreamableHttpError::Client)?;
                self.order.observe(&bytes);
                match serde_json::from_slice::<ServerJsonRpcMessage>(&bytes) {
                    Ok(parsed) if is_unmatched_error(&message, &parsed) => Err(
                        StreamableHttpError::UnexpectedServerResponse(Cow::Owned(format!(
                            "the error does not name the request it answers: {}",
                            String::from_utf8_lossy(&bytes)
                        ))),
                    ),
                    Ok(parsed) => Ok(StreamableHttpPostResponse::Json(parsed, session)),
                    Err(_) if expects_no_reply(&message) => {
                        Ok(StreamableHttpPostResponse::Accepted)
                    }
                    Err(error) => Err(StreamableHttpError::UnexpectedServerResponse(Cow::Owned(
                        format!("response is not JSON-RPC: {error}"),
                    ))),
                }
            }
            other if expects_no_reply(&message) && other.is_none() => {
                Ok(StreamableHttpPostResponse::Accepted)
            }
            other => Err(StreamableHttpError::UnexpectedContentType(other)),
        }
    }

    async fn delete_session(
        &self,
        uri: Arc<str>,
        session_id: Arc<str>,
        auth_header: Option<String>,
        custom_headers: HashMap<HeaderName, HeaderValue>,
    ) -> HttpResult<()> {
        let response = apply(
            self.client.delete(uri.as_ref()),
            custom_headers,
            auth_header,
        )
        .header(HEADER_SESSION_ID, session_id.as_ref())
        .send()
        .await
        .map_err(|error| StreamableHttpError::Client(error.into()))?;
        let status = response.status();
        if status.is_success() || status == reqwest::StatusCode::METHOD_NOT_ALLOWED {
            return Ok(());
        }
        Err(status_error(response).await)
    }

    async fn get_stream(
        &self,
        uri: Arc<str>,
        session_id: Option<Arc<str>>,
        last_event_id: Option<String>,
        auth_header: Option<String>,
        custom_headers: HashMap<HeaderName, HeaderValue>,
    ) -> HttpResult<BoxStream<'static, Result<Sse, SseError>>> {
        self.get_stream_with_max_sse_event_size(
            uri,
            session_id,
            last_event_id,
            auth_header,
            custom_headers,
            MAX_SSE_EVENT_BYTES,
        )
        .await
    }

    async fn get_stream_with_max_sse_event_size(
        &self,
        uri: Arc<str>,
        session_id: Option<Arc<str>>,
        last_event_id: Option<String>,
        auth_header: Option<String>,
        custom_headers: HashMap<HeaderName, HeaderValue>,
        max_sse_event_size: usize,
    ) -> HttpResult<BoxStream<'static, Result<Sse, SseError>>> {
        let mut request = apply(self.client.get(uri.as_ref()), custom_headers, auth_header)
            .header(reqwest::header::ACCEPT, EVENT_STREAM_MIME_TYPE);
        if let Some(session) = session_id {
            request = request.header(HEADER_SESSION_ID, session.as_ref());
        }
        if let Some(last) = last_event_id {
            request = request.header(HEADER_LAST_EVENT_ID, last);
        }
        let response = request
            .send()
            .await
            .map_err(|error| StreamableHttpError::Client(error.into()))?;
        if response.status() == reqwest::StatusCode::METHOD_NOT_ALLOWED {
            return Err(StreamableHttpError::ServerDoesNotSupportSse);
        }
        if !response.status().is_success() {
            return Err(status_error(response).await);
        }
        match content_type(&response) {
            Some(value) if value.starts_with(EVENT_STREAM_MIME_TYPE) => {
                Ok(self.observed(response, max_sse_event_size))
            }
            other => Err(StreamableHttpError::UnexpectedContentType(other)),
        }
    }
}

/// Parses a response body as SSE, refusing any single event larger than `max_event_bytes`.
pub(crate) fn bounded_sse(
    response: reqwest::Response,
    max_event_bytes: usize,
) -> BoxStream<'static, Result<Sse, SseError>> {
    let bytes = BoundedEvents {
        inner: response.bytes_stream().boxed(),
        limit: EventLimit::new(max_event_bytes),
        failed: false,
    };
    SseStream::from_bytes_stream(bytes).boxed()
}

/// Counts the bytes of the event being received; a blank line ends an event.
struct EventLimit {
    max: usize,
    event: usize,
    line_empty: bool,
    after_cr: bool,
}

impl EventLimit {
    fn new(max: usize) -> Self {
        Self {
            max,
            event: 0,
            line_empty: true,
            after_cr: false,
        }
    }

    fn observe(&mut self, chunk: &[u8]) -> Result<(), usize> {
        for &byte in chunk {
            if std::mem::take(&mut self.after_cr) && byte == b'\n' {
                continue;
            }
            if byte == b'\r' || byte == b'\n' {
                self.after_cr = byte == b'\r';
                if self.line_empty {
                    self.event = 0;
                }
                self.line_empty = true;
                continue;
            }
            self.line_empty = false;
            self.event += 1;
            if self.event > self.max {
                return Err(self.max);
            }
        }
        Ok(())
    }
}

/// Why an SSE body stopped: the connection failed, or one event outgrew the bound.
#[derive(Debug)]
enum BodyError {
    Read(reqwest::Error),
    TooLarge(usize),
}

impl std::fmt::Display for BodyError {
    fn fmt(&self, formatter: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            Self::Read(error) => write!(formatter, "{error}"),
            Self::TooLarge(max) => write!(
                formatter,
                "SSE event exceeded {max} bytes; expected smaller events"
            ),
        }
    }
}

impl std::error::Error for BodyError {}

struct BoundedEvents {
    inner: BoxStream<'static, Result<Bytes, reqwest::Error>>,
    limit: EventLimit,
    failed: bool,
}

impl Stream for BoundedEvents {
    type Item = Result<Bytes, BodyError>;

    fn poll_next(mut self: Pin<&mut Self>, context: &mut Context<'_>) -> Poll<Option<Self::Item>> {
        if self.failed {
            return Poll::Ready(None);
        }
        match self.inner.poll_next_unpin(context) {
            Poll::Ready(Some(Ok(chunk))) => match self.limit.observe(&chunk) {
                Ok(()) => Poll::Ready(Some(Ok(chunk))),
                Err(max) => {
                    self.failed = true;
                    Poll::Ready(Some(Err(BodyError::TooLarge(max))))
                }
            },
            Poll::Ready(Some(Err(error))) => {
                self.failed = true;
                Poll::Ready(Some(Err(BodyError::Read(error))))
            }
            Poll::Ready(None) => Poll::Ready(None),
            Poll::Pending => Poll::Pending,
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    use crate::mcp::fake_http::FakeHttpResponse;

    // Keep these explicit: they pin the transport contract rather than a helper's implementation.
    const JSON_LIMIT: usize = 16 * 1024 * 1024;
    const ERROR_LIMIT: usize = 64 * 1024;

    #[test]
    fn the_tls_configuration_prefers_post_quantum_key_exchange() {
        let config = tls_client_config().expect("the provider and the webpki roots agree");
        let preferred = config.crypto_provider().kx_groups[0].name();
        assert_eq!(
            preferred,
            rustls::NamedGroup::X25519MLKEM768,
            "expected first key exchange group: X25519MLKEM768 | received: {preferred:?}"
        );
    }

    #[test]
    fn declared_length_check_accepts_unknown_and_exact_lengths() {
        assert!(check_declared_length(None, 8).is_ok());
        assert!(check_declared_length(Some(8), 8).is_ok());
        assert!(matches!(
            check_declared_length(Some(9), 8),
            Err(HttpError::BodyTooLarge(8))
        ));
    }

    fn ping() -> ClientJsonRpcMessage {
        serde_json::from_str(r#"{"jsonrpc":"2.0","id":1,"method":"ping"}"#).unwrap()
    }

    async fn post(
        fake: &FakeHttpResponse,
        session: bool,
    ) -> HttpResult<StreamableHttpPostResponse> {
        McpHttp::new(http_client().unwrap(), Arc::default())
            .post_message(
                fake.url.clone().into(),
                ping(),
                session.then(|| "session".into()),
                None,
                HashMap::new(),
            )
            .await
    }

    #[tokio::test]
    async fn oversized_http_body_is_refused_before_eof_and_connection_is_closed() {
        for chunked in [false, true] {
            let fake = FakeHttpResponse::unfinished(
                400,
                "text/plain",
                vec![b'x'; ERROR_LIMIT + 1],
                chunked,
            )
            .await;
            let result =
                tokio::time::timeout(std::time::Duration::from_secs(5), post(&fake, false)).await;
            let result = result.expect("byte limit must settle the POST before EOF");
            assert!(
                matches!(result, Err(StreamableHttpError::Client(HttpError::Status { status: 400, ref body })) if body.contains("exceeded"))
            );
            tokio::time::timeout(std::time::Duration::from_secs(5), fake.finish())
                .await
                .expect("refusal must release the connection");
        }
    }

    #[tokio::test]
    async fn oversized_http_json_is_refused_without_content_length() {
        for chunked in [false, true] {
            let mut body =
                br#"{"jsonrpc":"2.0","id":1,"error":{"code":-32603,"message":"test"}}"#.to_vec();
            body.resize(JSON_LIMIT + 1, b' ');
            let fake = FakeHttpResponse::start(200, JSON_MIME_TYPE, body, chunked).await;
            let result = post(&fake, false).await;
            assert!(
                matches!(result, Err(ref error) if error.to_string().contains("exceeded 16777216 bytes")),
                "expected a byte-limit refusal"
            );
        }
    }

    #[tokio::test]
    async fn oversized_http_status_preserves_status_and_bounds_diagnostics() {
        for chunked in [false, true] {
            for (session, content_type) in [
                (false, "text/plain"),
                (true, "text/plain"),
                (true, JSON_MIME_TYPE),
            ] {
                let fake =
                    FakeHttpResponse::start(400, content_type, vec![b'x'; JSON_LIMIT + 1], chunked)
                        .await;
                let result = post(&fake, session).await;
                let Err(StreamableHttpError::Client(HttpError::Status { status, body })) = result
                else {
                    panic!("expected status retained for fallback");
                };
                assert_eq!(status, 400);
                assert!(
                    body.len() <= ERROR_LIMIT + 128 && body.contains("exceeded 65536 bytes"),
                    "expected a short diagnostic naming the 64 KiB limit | received {} bytes: {:?}",
                    body.len(),
                    body.chars().take(128).collect::<String>()
                );
            }
        }
    }

    #[tokio::test]
    async fn http_json_at_limit_and_session_rpc_errors_are_preserved() {
        for chunked in [false, true] {
            for (status, session, size) in [(200, false, JSON_LIMIT), (400, true, ERROR_LIMIT)] {
                let mut body =
                    br#"{"jsonrpc":"2.0","id":1,"error":{"code":-32603,"message":"test"}}"#
                        .to_vec();
                body.resize(size, b' ');
                let fake = FakeHttpResponse::start(status, JSON_MIME_TYPE, body, chunked).await;
                assert!(matches!(
                    post(&fake, session).await.unwrap(),
                    StreamableHttpPostResponse::Json(JsonRpcMessage::Error(_), _)
                ));
                fake.finish().await;
            }
        }
    }

    #[test]
    fn only_http_and_https_urls_are_accepted() {
        assert!(endpoint_url("http://127.0.0.1:9/mcp").is_ok());
        assert!(endpoint_url("https://mcp.example.test/mcp").is_ok());
        // Plain HTTP to a public host is allowed here: that decision belongs to the hub.
        assert!(endpoint_url("http://mcp.example.test/mcp").is_ok());
        let scheme = endpoint_url("ftp://example.test/").expect_err("expected ftp refused");
        assert!(
            scheme.contains("\"ftp\"") && scheme.contains("expected an http:// or https:// URL"),
            "expected the refusal to name the value and the expected shape | received {scheme}"
        );
        let invalid = endpoint_url("not a url").expect_err("expected a parse refusal");
        assert!(
            invalid.contains("\"not a url\"") && invalid.contains("expected an absolute"),
            "expected the refusal to name the value and the expected shape | received {invalid}"
        );
    }

    #[test]
    fn header_refusals_name_the_header_but_never_the_value() {
        let bad_value = BTreeMap::from([("X-Token".to_owned(), "secret\nvalue".to_owned())]);
        let error = header_map(&bad_value).expect_err("expected a refused value");
        assert!(
            error.contains("\"X-Token\""),
            "expected the header named | received {error}"
        );
        assert!(
            !error.contains("secret"),
            "expected no secret in the refusal | received {error}"
        );
        let bad_name = BTreeMap::from([("bad name".to_owned(), "v".to_owned())]);
        assert!(header_map(&bad_name).is_err());
    }

    #[test]
    fn protocol_headers_are_owned_by_the_transport() {
        let headers = BTreeMap::from([
            ("Accept".to_owned(), "text/html".to_owned()),
            ("Mcp-Session-Id".to_owned(), "forged".to_owned()),
            ("Authorization".to_owned(), "Bearer token".to_owned()),
        ]);
        let map = header_map(&headers).expect("valid headers");
        assert_eq!(
            map.len(),
            1,
            "expected only Authorization kept | received {map:?}"
        );
        let value = map
            .get(&HeaderName::from_static("authorization"))
            .expect("Authorization is forwarded");
        assert!(
            value.is_sensitive(),
            "expected secret headers marked sensitive"
        );
    }

    #[test]
    fn event_limit_counts_one_event_at_a_time() {
        let mut limit = EventLimit::new(8);
        assert_eq!(limit.observe(b"data: 1\n\ndata: 2\n\n"), Ok(()));
        assert_eq!(limit.observe(b"data: 1\r\n\r\ndata: 2\r\n\r\n"), Ok(()));
        let mut limit = EventLimit::new(8);
        assert_eq!(limit.observe(b"data: 1\ndata: 2\n"), Err(8));
    }
}
