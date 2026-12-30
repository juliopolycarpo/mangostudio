/**
 * Hook: add-connector form state, validation, and submission.
 */

import type { Connector } from '@mangostudio/shared/connectors';
import type { ProviderType } from '@mangostudio/shared/types';
import { useState } from 'react';

import { resolveApiErrorMessage } from '@/lib/utils';

import { addConnector } from '../api';
import { describeKeyCheckFailure, type KeyCheckMessages } from '../lib/key-check-failure';

interface ConnectorFormState {
  name: string;
  apiKey: string;
  provider: ProviderType;
  baseUrl: string;
  organizationId: string;
  projectId: string;
  source: Connector['source'];
}

const INITIAL_FORM: ConnectorFormState = {
  name: '',
  apiKey: '',
  provider: 'gemini',
  baseUrl: '',
  organizationId: '',
  projectId: '',
  source: 'bun-secrets',
};

interface UseConnectorFormOptions {
  onSuccess: (connectorId: string) => void | Promise<void>;
  errorRequired: string;
  baseUrlRequired: string;
  addError: string;
  keyCheckErrors: KeyCheckMessages;
}

export function useConnectorForm({
  onSuccess,
  errorRequired,
  baseUrlRequired,
  addError,
  keyCheckErrors,
}: UseConnectorFormOptions) {
  const [form, setForm] = useState<ConnectorFormState>(INITIAL_FORM);
  const [isSaving, setIsSaving] = useState(false);
  const [formError, setFormError] = useState<string | null>(null);
  const [showKey, setShowKey] = useState(false);

  const reset = () => {
    setForm(INITIAL_FORM);
    setFormError(null);
    setShowKey(false);
  };

  const submit = async () => {
    if (!form.name.trim() || (form.provider !== 'chatgpt' && !form.apiKey.trim())) {
      setFormError(errorRequired);
      return;
    }
    if (form.provider === 'chatgpt') return;
    if (form.provider === 'openai-compatible' && !form.baseUrl.trim()) {
      setFormError(baseUrlRequired);
      return;
    }

    setIsSaving(true);
    setFormError(null);

    try {
      const body: Parameters<typeof addConnector>[0] = {
        name: form.name,
        apiKey: form.apiKey,
        source: form.source,
        provider: form.provider,
      };
      if (form.provider === 'openai-compatible' && form.baseUrl.trim()) {
        body.baseUrl = form.baseUrl.trim();
      }
      if (form.provider === 'deepseek' && form.baseUrl.trim()) {
        body.baseUrl = form.baseUrl.trim();
      }
      if (form.provider === 'openai') {
        if (form.organizationId.trim()) body.organizationId = form.organizationId.trim();
        if (form.projectId.trim()) body.projectId = form.projectId.trim();
      }

      const { id } = await addConnector(body);
      await onSuccess(id);
      reset();
    } catch (err) {
      setFormError(
        describeKeyCheckFailure(err, keyCheckErrors) ?? resolveApiErrorMessage(err, addError)
      );
    } finally {
      setIsSaving(false);
    }
  };

  return { form, setForm, isSaving, formError, showKey, setShowKey, submit, reset };
}
