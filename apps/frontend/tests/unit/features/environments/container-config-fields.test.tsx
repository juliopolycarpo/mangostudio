/** The "Run as" box, and the hint that points at it once a folder is mounted. */

import { describe, expect, it } from 'bun:test';

import { en, ptBR } from '@mangostudio/shared/i18n';
import userEvent from '@testing-library/user-event';
import { useState } from 'react';

import { ContainerConfigFields } from '../../../../src/features/environments/components/ContainerConfigFields';
import {
  type ContainerFormFields,
  defaultContainerForm,
  validateContainerForm,
} from '../../../../src/features/environments/container-form';
import { render, screen } from '../../../support/harness/render';

const labels = en.environments.entities.container;

function ContainerFormFixture({ initial }: { readonly initial: Partial<ContainerFormFields> }) {
  const [form, setForm] = useState({ ...defaultContainerForm(), image: 'node:22', ...initial });
  return (
    <ContainerConfigFields
      idPrefix="fixture"
      form={form}
      errors={validateContainerForm(form)}
      onChange={(patch) => setForm((current) => ({ ...current, ...patch }))}
    />
  );
}

const runAsInput = () => screen.getByLabelText<HTMLInputElement>(new RegExp('^Run as'));

describe('running a container as a chosen user', () => {
  it('points at the setting only while a folder is mounted and no user is chosen', async () => {
    render(<ContainerFormFixture initial={{}} />);
    expect(screen.queryByText(labels.mountsRunAsHint)).toBeNull();

    await userEvent.click(screen.getByRole('button', { name: labels.mountAdd }));
    expect(screen.getByText(labels.mountsRunAsHint)).toBeInTheDocument();

    await userEvent.type(runAsInput(), '1000:1000');
    expect(screen.queryByText(labels.mountsRunAsHint)).toBeNull();
    expect(screen.queryByText(labels.runAsInvalid)).toBeNull();
  });

  it('says what a user must look like when the text is not one', async () => {
    render(<ContainerFormFixture initial={{}} />);
    await userEvent.type(runAsInput(), 'node');
    expect(screen.getByText(labels.runAsInvalid)).toBeInTheDocument();
  });

  it('has its own words in both languages', () => {
    const translated = ptBR.environments.entities.container;
    for (const key of ['runAsLabel', 'runAsHint', 'runAsInvalid', 'mountsRunAsHint'] as const) {
      expect(translated[key], key).not.toBe(labels[key]);
    }
  });
});
