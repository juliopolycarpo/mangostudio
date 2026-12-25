import { expect, it, jest } from 'bun:test';

import { en } from '@mangostudio/shared/i18n';
import { screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';

import { ChooseWorkdirButton } from '../../../src/features/workspace/components/ChooseWorkdirButton';
import { render } from '../../support/harness/render';

it('opens the folder picker from the keyboard', async () => {
  const onClick = jest.fn();
  const user = userEvent.setup();
  render(<ChooseWorkdirButton onClick={onClick} />);

  await user.tab();
  expect(screen.getByRole('button', { name: en.workspace.chooseWorkdir })).toHaveFocus();
  await user.keyboard('{Enter}');

  expect(onClick).toHaveBeenCalledTimes(1);
});
