/**
 * The composer's effort chip offers the efforts the provider takes, and states
 * a value the selected agent sets instead of offering to change it.
 */

import { describe, expect, it, jest } from 'bun:test';

import { screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';

import { ThinkingToggle } from '../../../src/components/layout/ThinkingToggle';
import { render } from '../../support/harness/render';

function renderToggle(overrides: Partial<React.ComponentProps<typeof ThinkingToggle>> = {}) {
  const props: React.ComponentProps<typeof ThinkingToggle> = {
    enabled: true,
    effort: 'medium',
    efforts: ['low', 'medium', 'high'],
    enabledSetByAgent: false,
    effortSetByAgent: false,
    onToggle: jest.fn(),
    onEffortChange: jest.fn(),
    ...overrides,
  };
  return { ...render(<ThinkingToggle {...props} />), props };
}

describe('ThinkingToggle', () => {
  it('hides the effort chip until thinking is on', () => {
    renderToggle({ enabled: false });

    expect(screen.getByRole('button', { name: 'Reasoning' })).toBeInTheDocument();
    expect(screen.queryByRole('combobox', { name: 'Effort' })).toBeNull();
  });

  // Both runners state effort as a key and a value (`effort: high`).
  it('reads as a key and a value, like the external runner’s effort chip', () => {
    renderToggle({ effort: 'medium' });

    expect(screen.getByRole('combobox', { name: 'Effort' })).toHaveTextContent('effort:Medium');
  });

  it('offers the efforts the provider takes and no others', async () => {
    const user = userEvent.setup();
    renderToggle({ effort: 'max', efforts: ['high', 'max'] });

    const chip = screen.getByRole('combobox', { name: 'Effort' });
    expect(chip).toHaveTextContent('Maximum');
    await user.click(chip);

    expect(screen.getAllByRole('option').map((option) => option.textContent)).toEqual([
      'High',
      'Maximum',
    ]);
  });

  it('states values the agent sets, and says where to change them', () => {
    renderToggle({
      enabled: true,
      effort: 'high',
      enabledSetByAgent: true,
      effortSetByAgent: true,
    });

    expect(screen.queryByRole('button', { name: 'Reasoning' })).toBeNull();
    expect(screen.queryByRole('combobox', { name: 'Effort' })).toBeNull();
    expect(screen.getByText('High')).toBeInTheDocument();
    expect(screen.getAllByText(/set by the selected agent/i)).toHaveLength(2);
  });

  it('reports a picked effort to the caller', async () => {
    const user = userEvent.setup();
    const { props } = renderToggle();

    await user.click(screen.getByRole('combobox', { name: 'Effort' }));
    await user.click(screen.getByRole('option', { name: 'Low' }));

    expect(props.onEffortChange).toHaveBeenCalledWith('low');
  });

  it('toggles thinking off from the pressed chip', async () => {
    const user = userEvent.setup();
    const { props } = renderToggle();

    const toggle = screen.getByRole('button', { name: 'Reasoning' });
    expect(toggle).toHaveAttribute('aria-pressed', 'true');
    await user.click(toggle);

    expect(props.onToggle).toHaveBeenCalledWith(false);
  });
});
