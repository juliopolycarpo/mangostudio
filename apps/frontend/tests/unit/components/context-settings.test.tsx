import { describe, expect, it, jest } from 'bun:test';

import { fireEvent, screen } from '@testing-library/react';

import { ContextSettings } from '../../../src/components/settings/ContextSettings';
import { DEFAULT_CONTEXT_SETTINGS } from '../../../src/hooks/use-global-settings';
import { render } from '../../support/harness/render';
import { chooseOption } from '../../support/harness/select';

function renderSettings(overrides: Partial<React.ComponentProps<typeof ContextSettings>> = {}) {
  const props: React.ComponentProps<typeof ContextSettings> = {
    settings: DEFAULT_CONTEXT_SETTINGS,
    availableModels: [
      {
        modelId: 'gpt-4o-mini',
        resourceName: 'gpt-4o-mini',
        displayName: 'GPT-4o mini',
        supportedActions: ['chat'],
      },
    ],
    setCompactionBehavior: jest.fn(),
    setWarningThreshold: jest.fn(),
    setDangerThreshold: jest.fn(),
    setHardStopThreshold: jest.fn(),
    setPreferredSummaryModel: jest.fn(),
    ...overrides,
  };

  render(<ContextSettings {...props} />);
  return props;
}

describe('ContextSettings', () => {
  it('renders the context settings sections', () => {
    renderSettings();

    expect(screen.getByText('Context')).toBeInTheDocument();
    expect(screen.getByLabelText('Compaction behavior')).toBeInTheDocument();
    expect(screen.getByLabelText('Preferred summary model')).toBeInTheDocument();
  });

  /** The number field carries the value and the hint carries the unit; a readout would say both twice. */
  it('shows each threshold once, with the unit in the hint', () => {
    renderSettings();

    expect(screen.queryByText(/% of context/)).not.toBeInTheDocument();
    expect(screen.getAllByText(/percentage of the window/i)).toHaveLength(3);
    expect(screen.getAllByRole('spinbutton')).toHaveLength(3);
  });

  // The threshold only picks the warning's wording; a chat past it goes on.
  it('names the last threshold for the warning it gives, not for a stop', () => {
    renderSettings();

    expect(screen.getByRole('spinbutton', { name: 'Critical threshold' })).toHaveValue(97);
    expect(screen.queryByText(/hard stop/i)).toBeNull();
    expect(screen.getByText(/The chat is not stopped/)).toBeInTheDocument();
  });

  // The owner may answer a commit with another number; leaving the field must not send it again.
  it('commits a typed threshold once', () => {
    const props = renderSettings();
    const field = screen.getByRole('spinbutton', { name: 'Critical threshold' });

    fireEvent.change(field, { target: { value: '80' } });
    fireEvent.blur(field);

    expect(props.setHardStopThreshold).toHaveBeenCalledTimes(1);
  });

  it('commits a number outside the range on leaving the field', () => {
    const props = renderSettings();
    const field = screen.getByRole('spinbutton', { name: 'Critical threshold' });

    fireEvent.change(field, { target: { value: '12' } });
    fireEvent.blur(field);

    expect(props.setHardStopThreshold).toHaveBeenCalledWith(0.5);
  });

  it('updates compaction behavior through the provided setter', async () => {
    const props = renderSettings();

    await chooseOption('Compaction behavior', 'Turn prompts off');

    expect(props.setCompactionBehavior).toHaveBeenCalledWith('off');
  });

  // One toggle decides, and it is on each provider's page.
  it('offers no provider-side compaction toggle', () => {
    renderSettings();

    expect(screen.queryByRole('switch')).toBeNull();
    expect(screen.queryByRole('checkbox')).toBeNull();
  });
});
