/**
 * ElicitationCard treats the server part status as authoritative: a mounted
 * card must lose its controls the moment the prop turns terminal (live SSE
 * status or refetch), and a stale 404 submit must reconcile silently instead
 * of showing the generic submit error.
 */

import { afterEach, beforeEach, describe, expect, it, jest, mock } from 'bun:test';

import type { MessagePart } from '@mangostudio/shared/types';

import { ApiError } from '../../../../src/lib/utils';
import { fireEvent, render, screen, waitFor, within } from '../../../support/harness/render';

const respondMock = jest.fn();

// Import the real namespace, register the mock over it, then import the
// subject — `mock.module` is not hoisted and static imports are.
const actualService = await import('../../../../src/services/mcp-elicitation-service');

void mock.module('../../../../src/services/mcp-elicitation-service', () => ({
  ...actualService,
  respondMcpElicitation: respondMock,
}));

const { McpElicitationGoneError } = actualService;
const { ElicitationCard } =
  await import('../../../../src/features/chat/components/ElicitationCard');

type ElicitationPart = Extract<MessagePart, { type: 'mcp_elicitation' }>;

function makePart(overrides: Partial<ElicitationPart> = {}): ElicitationPart {
  return {
    type: 'mcp_elicitation',
    elicitationId: 'elicit-1',
    toolCallId: 'tool-mcp',
    serverSlug: 'demo',
    message: 'Choose a tier',
    fields: [],
    status: 'pending',
    ...overrides,
  };
}

describe('ElicitationCard', () => {
  // The same idiom a question card uses: options grouped under the field's own
  // words, a round face for a pick-one field and a square one for pick-several,
  // and a free-text field named by its label.
  it('names each field and draws its options by how many it takes', () => {
    render(
      <ElicitationCard
        part={makePart({
          fields: [
            {
              name: 'tier',
              title: 'Tier',
              required: true,
              kind: 'enum',
              options: [
                { value: 'free', label: 'Free' },
                { value: 'pro', label: 'Pro' },
              ],
            },
            {
              name: 'regions',
              title: 'Regions',
              required: false,
              kind: 'multi_enum',
              options: [{ value: 'eu', label: 'EU' }],
            },
            { name: 'email', title: 'Email', required: false, kind: 'string' },
          ],
        })}
      />
    );

    const tier = screen.getByRole('group', { name: 'Tier' });
    const free = within(tier).getByRole('button', { name: 'Free' });
    expect(free.querySelector('[data-choice-kind]')).toHaveAttribute('data-choice-kind', 'one');
    const regions = screen.getByRole('group', { name: 'Regions' });
    expect(
      within(regions).getByRole('button', { name: 'EU' }).querySelector('[data-choice-kind]')
    ).toHaveAttribute('data-choice-kind', 'several');
    expect(screen.getByRole('textbox', { name: 'Email' })).toBeInTheDocument();
  });

  it('disables a mounted card when the part prop turns terminal', () => {
    const { rerender } = render(<ElicitationCard part={makePart()} />);
    expect(screen.getByRole('button', { name: 'Submit' })).toBeTruthy();

    rerender(<ElicitationCard part={makePart({ status: 'declined' })} />);

    expect(screen.queryByRole('button', { name: 'Submit' })).toBeNull();
    expect(screen.getByText('Declined')).toBeTruthy();
  });

  it('renders a refetched terminal part non-interactive from the start', () => {
    render(<ElicitationCard part={makePart({ status: 'cancelled' })} />);
    expect(screen.queryByRole('button', { name: 'Submit' })).toBeNull();
    expect(screen.getByText('Cancelled')).toBeTruthy();
  });

  it('shows the terminal state after a successful response', async () => {
    respondMock.mockResolvedValueOnce({ ok: true, status: 'accepted' });
    render(<ElicitationCard part={makePart()} />);

    fireEvent.click(screen.getByRole('button', { name: 'Submit' }));

    await waitFor(() => expect(screen.getByText('Responded')).toBeTruthy());
    expect(screen.queryByRole('button', { name: 'Submit' })).toBeNull();
  });

  const withDefaults: ElicitationPart['fields'] = [
    {
      name: 'region',
      title: 'Region',
      required: true,
      kind: 'enum',
      default: 'us',
      options: [
        { value: 'us', label: 'US' },
        { value: 'eu', label: 'EU' },
      ],
    },
    { name: 'production', title: 'Production', required: true, kind: 'boolean' },
  ];

  /** The labels of every option and toggle the card draws: none, once it holds no answers. */
  const drawnChoices = () =>
    screen.queryAllByRole('button').map((button) => button.textContent ?? '');

  it('shows no values for a form it did not send, only the field names', () => {
    render(<ElicitationCard part={makePart({ status: 'accepted', fields: withDefaults })} />);

    expect(screen.getByText('Region')).toBeInTheDocument();
    expect(screen.getByText('Production')).toBeInTheDocument();
    expect(drawnChoices(), 'expected no default shown as an answer').toEqual([]);
    expect(screen.getByText('Answers are not kept after they are sent.')).toBeInTheDocument();
  });

  it('keeps what it sent on screen until it is remounted', async () => {
    respondMock.mockResolvedValueOnce({ ok: true, status: 'accepted' });
    const part = makePart({ elicitationId: 'elicit-sent', fields: withDefaults });
    const first = render(<ElicitationCard part={part} />);
    fireEvent.click(screen.getByRole('button', { name: 'EU' }));
    fireEvent.click(screen.getByRole('button', { name: 'Submit' }));

    await waitFor(() => expect(screen.getByText('Responded')).toBeInTheDocument());
    expect(screen.getByRole('button', { name: 'EU' })).toHaveAttribute('aria-pressed', 'true');

    first.unmount();
    render(<ElicitationCard part={{ ...part, status: 'accepted' }} />);
    expect(drawnChoices()).toEqual([]);
  });

  it('claims no lost answers for a form nobody answered', () => {
    render(<ElicitationCard part={makePart({ status: 'declined', fields: withDefaults })} />);

    expect(drawnChoices()).toEqual([]);
    expect(screen.queryByText('Answers are not kept after they are sent.')).toBeNull();
  });

  it('reconciles a stale 404 without showing the generic submit error', async () => {
    respondMock.mockRejectedValueOnce(new McpElicitationGoneError('gone'));
    render(<ElicitationCard part={makePart()} />);

    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));

    await waitFor(() => expect(respondMock).toHaveBeenCalled());
    expect(screen.queryByText('Could not send your response. Try again.')).toBeNull();
  });

  it('keeps the generic submit error for real failures', async () => {
    respondMock.mockRejectedValueOnce(new Error('network down'));
    render(<ElicitationCard part={makePart()} />);

    fireEvent.click(screen.getByRole('button', { name: 'Decline' }));

    await waitFor(() =>
      expect(screen.getByText('Could not send your response. Try again.')).toBeTruthy()
    );
  });

  it('shows the reason the hub gave for refusing an answer', async () => {
    respondMock.mockRejectedValueOnce(new ApiError({ error: 'tier must be one of: free, pro' }));
    render(<ElicitationCard part={makePart()} />);

    fireEvent.click(screen.getByRole('button', { name: 'Decline' }));

    expect(await screen.findByText('tier must be one of: free, pro')).toBeTruthy();
  });

  describe('answers a strict MCP server accepts', () => {
    const originalTimeZone = process.env.TZ;

    beforeEach(() => {
      // A zone with an offset: in UTC a dropped zone would go unnoticed.
      process.env.TZ = 'America/Sao_Paulo';
      respondMock.mockReset();
      respondMock.mockResolvedValue({ ok: true, status: 'accepted' });
    });

    afterEach(() => {
      if (originalTimeZone === undefined) delete process.env.TZ;
      else process.env.TZ = originalTimeZone;
    });

    const submit = () => fireEvent.click(screen.getByRole('button', { name: 'Submit' }));

    it('sends a date-time with its time zone, and shows the default in local time', async () => {
      render(
        <ElicitationCard
          part={makePart({
            fields: [
              {
                name: 'start',
                title: 'Start',
                required: true,
                kind: 'string',
                format: 'date-time',
              },
              {
                name: 'end',
                title: 'End',
                required: true,
                kind: 'string',
                format: 'date-time',
                default: '2026-12-24T15:30:00Z',
              },
            ],
          })}
        />
      );

      expect(screen.getByLabelText('End')).toHaveValue('2026-12-24T12:30');
      fireEvent.change(screen.getByLabelText('Start'), { target: { value: '2026-12-24T10:00' } });
      submit();

      await waitFor(() =>
        expect(respondMock).toHaveBeenCalledWith('elicit-1', {
          action: 'accept',
          content: { start: '2026-12-24T13:00:00.000Z', end: '2026-12-24T15:30:00.000Z' },
        })
      );
    });

    it('does not send a value outside the limits of its field', async () => {
      render(
        <ElicitationCard
          part={makePart({
            fields: [
              { name: 'age', title: 'Age', required: true, kind: 'number', minimum: 18 },
              { name: 'email', title: 'Email', required: true, kind: 'string', format: 'email' },
            ],
          })}
        />
      );
      const age = screen.getByLabelText('Age');
      const email = screen.getByLabelText('Email');

      fireEvent.change(age, { target: { value: '7' } });
      fireEvent.change(email, { target: { value: 'ana@example.com' } });
      submit();
      fireEvent.change(age, { target: { value: '18.5' } });
      fireEvent.change(email, { target: { value: 'ana' } });
      submit();
      expect(respondMock.mock.calls).toEqual([]);

      fireEvent.change(email, { target: { value: 'ana@example.com' } });
      submit();
      await waitFor(() =>
        expect(respondMock.mock.calls).toEqual([
          ['elicit-1', { action: 'accept', content: { age: 18.5, email: 'ana@example.com' } }],
        ])
      );
    });

    // A browser clears a number input that is given "NaN", and with it a "-" or a
    // "1e" the user has just typed: "-5" was then sent as 5.
    it('never writes NaN into a number input', async () => {
      const valueProperty = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value');
      if (!valueProperty?.set) throw new Error('expected HTMLInputElement.value to have a setter');
      const { set: setValue } = valueProperty;
      const written: string[] = [];
      Object.defineProperty(HTMLInputElement.prototype, 'value', {
        ...valueProperty,
        set(this: HTMLInputElement, next: string) {
          written.push(String(next));
          setValue.call(this, next);
        },
      });
      try {
        render(
          <ElicitationCard
            part={makePart({
              fields: [
                { name: 'offset', title: 'Offset', required: true, kind: 'number' },
                { name: 'count', title: 'Count', required: false, kind: 'integer' },
              ],
            })}
          />
        );
        const offset = screen.getByLabelText('Offset');
        expect(offset).toHaveAttribute('value', '');
        expect(screen.getByLabelText('Count')).toHaveAttribute('value', '');

        fireEvent.change(offset, { target: { value: '7' } });
        expect(screen.getByRole('button', { name: 'Submit' })).toBeEnabled();
        fireEvent.change(offset, { target: { value: '' } });
        expect(screen.getByRole('button', { name: 'Submit' })).toBeDisabled();
        fireEvent.change(offset, { target: { value: '-5' } });
        submit();

        await waitFor(() =>
          expect(respondMock.mock.calls).toEqual([
            ['elicit-1', { action: 'accept', content: { offset: -5 } }],
          ])
        );
        expect(written).not.toContain('NaN');
      } finally {
        Object.defineProperty(HTMLInputElement.prototype, 'value', valueProperty);
      }
    });

    it('enables Submit only for a number of options the server takes', () => {
      render(
        <ElicitationCard
          part={makePart({
            fields: [
              {
                name: 'regions',
                title: 'Regions',
                required: true,
                kind: 'multi_enum',
                minItems: 2,
                maxItems: 2,
                options: ['eu', 'us', 'br'].map((value) => ({ value, label: value })),
              },
            ],
          })}
        />
      );
      const enabledByCount = ['eu', 'us', 'br'].map((name) => {
        fireEvent.click(screen.getByRole('button', { name }));
        return !screen.getByRole<HTMLButtonElement>('button', { name: 'Submit' }).disabled;
      });
      expect(enabledByCount).toEqual([false, true, false]);
      expect(screen.getByText('Number of options to select: 2')).toBeInTheDocument();
    });
  });

  it('keeps a typed answer while the row is unmounted, never in browser storage, until sent', async () => {
    respondMock.mockResolvedValue({ ok: true, status: 'accepted' });
    const part = makePart({
      elicitationId: 'elicit-draft',
      fields: [{ name: 'token', title: 'Token', required: true, kind: 'string' }],
    });
    const token = () => screen.getByRole('textbox', { name: 'Token' });

    const first = render(<ElicitationCard part={part} />);
    fireEvent.change(token(), { target: { value: 'sk-secret' } });
    first.unmount();

    const again = render(<ElicitationCard part={part} />);
    expect(token()).toHaveValue('sk-secret');
    expect(JSON.stringify([{ ...sessionStorage }, { ...localStorage }])).not.toContain('sk-secret');

    fireEvent.click(screen.getByRole('button', { name: 'Submit' }));
    await waitFor(() => expect(screen.queryByRole('button', { name: 'Submit' })).toBeNull());
    again.unmount();
    render(<ElicitationCard part={part} />);
    expect(token()).toHaveValue('');
  });
});
