/**
 * Unit tests for the parameter field's fallback display.
 *
 * A tool parameter can hold a value no option carries — one never set, or one
 * naming an image model the catalog has since dropped. The field still shows
 * the first row so the trigger names something, and the point of these tests
 * is that showing it must not also mean *selecting* it: `Select` commits
 * nothing for a row it believes is already chosen, so a fallback routed
 * through `value` would make the visible row the one option nothing could pick.
 */

import { beforeEach, describe, expect, it, jest } from 'bun:test';

import type { ModelCatalogResponse } from '@mangostudio/shared/catalog';
import type { ToolParameterDescriptor } from '@mangostudio/shared/tool-settings';
import userEvent from '@testing-library/user-event';
import { useState } from 'react';

import { ToolParameterField } from '../../../src/features/settings/tools/components/ToolParameterField';
import { fireEvent, render, screen } from '../../support/harness/render';
import { chooseOption } from '../../support/harness/select';
import { installFetchScenario } from '../../support/mocks/create-fetch-scenario';

const SELECT_DESCRIPTOR: ToolParameterDescriptor = {
  name: 'quality',
  label: 'Quality',
  type: 'select',
  required: false,
  options: [
    { value: 'standard', label: 'Standard' },
    { value: 'high', label: 'High' },
  ],
};

const MODEL_DESCRIPTOR: ToolParameterDescriptor = {
  name: 'model',
  label: 'Image model',
  type: 'string',
  required: false,
  modelType: 'image',
};

const CATALOG: ModelCatalogResponse = {
  configured: true,
  status: 'ready',
  allModels: [],
  textModels: [],
  imageModels: [
    {
      modelId: 'gpt-image-1',
      resourceName: 'gpt-image-1',
      displayName: 'GPT Image 1',
      supportedActions: ['generate'],
      provider: 'openai',
    },
  ],
  discoveredTextModels: [],
  discoveredImageModels: [],
};

describe('a tool setting that must name a timezone', () => {
  const renderTimezone = () => {
    const onChange = jest.fn();
    render(
      <ToolParameterField
        toolName="get_current_datetime"
        descriptor={{
          name: 'timezone',
          label: 'Default timezone',
          type: 'string',
          format: 'timezone',
          required: true,
        }}
        value="UTC"
        onChange={onChange}
        disabled={false}
      />
    );
    return { onChange, field: screen.getByRole('textbox', { name: 'Default timezone' }) };
  };

  it('is saved when the field is left, not while it is half typed', () => {
    const { onChange, field } = renderTimezone();

    fireEvent.change(field, { target: { value: 'America/Sao' } });
    fireEvent.change(field, { target: { value: ' America/Sao_Paulo ' } });
    expect(onChange).not.toHaveBeenCalled();
    fireEvent.blur(field);

    expect(onChange.mock.calls).toEqual([['America/Sao_Paulo']]);
  });

  it('says what is wrong with an unknown one, keeps the text and saves nothing', () => {
    const { onChange, field } = renderTimezone();

    fireEvent.change(field, { target: { value: 'Sao Paulo' } });
    fireEvent.keyDown(field, { key: 'Enter' });

    expect(onChange).not.toHaveBeenCalled();
    expect(field).toHaveValue('Sao Paulo');
    expect(field).toBeInvalid();
    expect(field).toHaveAccessibleDescription(
      'There is no timezone “Sao Paulo”. Use a name such as America/Sao_Paulo.'
    );

    fireEvent.keyDown(field, { key: 'Escape' });
    expect(field).toHaveValue('UTC');
    expect(field).not.toBeInvalid();
  });
});

describe('ToolParameterField', () => {
  const fetchScenario = installFetchScenario();

  beforeEach(() => {
    fetchScenario.respondWithJson('GET', '/api/settings/models', { body: CATALOG });
  });

  it('shows the first option when the stored value matches none', () => {
    render(
      <ToolParameterField
        toolName="read_file"
        descriptor={SELECT_DESCRIPTOR}
        value="retired"
        onChange={jest.fn()}
        disabled={false}
      />
    );

    expect(screen.getByRole('combobox', { name: 'Quality' })).toHaveTextContent('Standard');
  });

  it('still commits the first option when it is only the fallback display', async () => {
    const onChange = jest.fn();
    render(
      <ToolParameterField
        toolName="read_file"
        descriptor={SELECT_DESCRIPTOR}
        value="retired"
        onChange={onChange}
        disabled={false}
      />
    );

    await chooseOption('Quality', 'Standard');

    expect(onChange).toHaveBeenCalledWith('standard');
  });

  it('lets a dropped image model be changed back to auto', async () => {
    const onChange = jest.fn();
    render(
      <ToolParameterField
        toolName="read_file"
        descriptor={MODEL_DESCRIPTOR}
        value="dall-e-2"
        onChange={onChange}
        disabled={false}
      />
    );

    await chooseOption('Image model', 'Auto (first available)');

    expect(onChange).toHaveBeenCalledWith('auto');
  });
});

const NUMBER_DESCRIPTOR: ToolParameterDescriptor = {
  name: 'timeoutSeconds',
  label: 'Timeout (seconds)',
  type: 'number',
  required: false,
  defaultValue: 60,
  min: 5,
  max: 600,
};

describe('ToolParameterField number editing', () => {
  function renderNumber(value: unknown = 60, descriptor = NUMBER_DESCRIPTOR) {
    const onChange = jest.fn();
    const view = render(
      <ToolParameterField
        toolName="read_file"
        descriptor={descriptor}
        value={value}
        onChange={onChange}
        disabled={false}
      />
    );
    return { ...view, onChange, input: screen.getByRole('spinbutton') as HTMLInputElement };
  }

  it('holds every prefix locally and commits the complete number on blur', () => {
    const { input, onChange } = renderNumber();
    for (const value of ['', '1', '10', '100']) {
      fireEvent.change(input, { target: { value } });
      expect(input.value).toBe(value);
      expect(onChange).not.toHaveBeenCalled();
    }
    fireEvent.blur(input);
    expect(onChange).toHaveBeenCalledTimes(1);
    expect(onChange).toHaveBeenCalledWith(100);
  });

  it('commits on Enter without submitting the surrounding form or repeating on blur', () => {
    const { input, onChange } = renderNumber();
    fireEvent.change(input, { target: { value: '100' } });
    expect(fireEvent.keyDown(input, { key: 'Enter' })).toBe(false);
    fireEvent.blur(input);
    expect(onChange).toHaveBeenCalledTimes(1);
    expect(onChange).toHaveBeenCalledWith(100);
  });

  it('discards the draft on Escape, including the later blur', () => {
    const { input, onChange } = renderNumber();
    fireEvent.change(input, { target: { value: '100' } });
    fireEvent.keyDown(input, { key: 'Escape' });
    expect(input.value).toBe('60');
    fireEvent.blur(input);
    expect(onChange).not.toHaveBeenCalled();
  });

  for (const [draft, saved] of [
    ['0', 5],
    ['1', 5],
    ['601', 600],
  ] as const) {
    it(`saves the nearest limit, ${saved}, for ${draft}`, () => {
      const { input, onChange } = renderNumber();
      fireEvent.change(input, { target: { value: draft } });
      fireEvent.blur(input);
      expect(onChange.mock.calls).toEqual([[saved]]);
    });
  }

  for (const value of ['', '1e999']) {
    it(`restores the effective value without saving invalid draft ${JSON.stringify(value)}`, () => {
      const { input, onChange } = renderNumber();
      fireEvent.change(input, { target: { value } });
      fireEvent.blur(input);
      expect(input.value).toBe('60');
      expect(onChange).not.toHaveBeenCalled();
    });
  }

  for (const value of ['5', '600', '5.5']) {
    it(`accepts the API-valid number ${value}`, () => {
      const { input, onChange } = renderNumber();
      fireEvent.change(input, { target: { value } });
      fireEvent.blur(input);
      expect(onChange).toHaveBeenCalledWith(Number(value));
    });
  }

  it('does not save an unchanged numeric value', () => {
    const { input, onChange } = renderNumber();
    fireEvent.change(input, { target: { value: '060' } });
    fireEvent.blur(input);
    expect(onChange).not.toHaveBeenCalled();
    expect(Number(input.value)).toBe(60);
  });

  it('preserves a draft across descriptor updates and adopts updates when idle', () => {
    const { input, onChange, rerender } = renderNumber();
    fireEvent.change(input, { target: { value: '100' } });
    rerender(
      <ToolParameterField
        toolName="read_file"
        descriptor={NUMBER_DESCRIPTOR}
        value={90}
        onChange={onChange}
        disabled={false}
      />
    );
    expect(input.value).toBe('100');
    fireEvent.keyDown(input, { key: 'Escape' });
    expect(input.value).toBe('90');
    rerender(
      <ToolParameterField
        toolName="read_file"
        descriptor={NUMBER_DESCRIPTOR}
        value={120}
        onChange={onChange}
        disabled={false}
      />
    );
    expect(input.value).toBe('120');
    expect(onChange).not.toHaveBeenCalled();
  });

  it('restores the default after clearing an unset parameter', () => {
    const { input, onChange } = renderNumber(null);
    fireEvent.change(input, { target: { value: '' } });
    fireEvent.blur(input);
    expect(input.value).toBe('60');
    expect(onChange).not.toHaveBeenCalled();
  });
});

const STRING_LIST_DESCRIPTOR: ToolParameterDescriptor = {
  name: 'deniedEnvVars',
  label: 'Blocked variables',
  type: 'string_list',
  required: false,
};

describe('ToolParameterField list editing', () => {
  function StringListHarness({ onChange }: { onChange: (value: unknown) => void }) {
    const [value, setValue] = useState<unknown>(['PATH']);
    return (
      <>
        <button type="button" onClick={() => setValue(['REMOTE'])}>
          remote change
        </button>
        <ToolParameterField
          toolName="read_file"
          descriptor={STRING_LIST_DESCRIPTOR}
          value={value}
          onChange={(next) => {
            onChange(next);
            setValue(next);
          }}
          disabled={false}
        />
      </>
    );
  }

  it('keeps entries typed one per line apart', async () => {
    const onChange = jest.fn();
    render(<StringListHarness onChange={onChange} />);
    const list = screen.getByRole('textbox', { name: 'Blocked variables' });

    await userEvent.clear(list);
    await userEvent.type(list, 'AWS_KEY{Enter}  GH_TOKEN {Enter}');

    expect(list).toHaveValue('AWS_KEY\n  GH_TOKEN \n');
    expect(onChange).toHaveBeenLastCalledWith(['AWS_KEY', 'GH_TOKEN']);
    fireEvent.blur(list);
    expect(list).toHaveValue('AWS_KEY\nGH_TOKEN');
  });

  it('shows a value changed elsewhere instead of the text being typed', () => {
    render(<StringListHarness onChange={jest.fn()} />);
    const list = screen.getByRole('textbox', { name: 'Blocked variables' });
    fireEvent.change(list, { target: { value: 'AWS_KEY\n' } });
    expect(list).toHaveValue('AWS_KEY\n');

    fireEvent.click(screen.getByRole('button', { name: 'remote change' }));

    expect(list).toHaveValue('REMOTE');
  });
});

describe('ToolParameterField path list', () => {
  it('neither adds nor saves a path while an IME is composing', () => {
    const onChange = jest.fn();
    render(
      <ToolParameterField
        toolName="read_file"
        descriptor={{ name: 'allowedPaths', label: 'Allowed', type: 'path_list', required: false }}
        value={[{ path: '/srv/a', enabled: true }]}
        onChange={onChange}
        disabled={false}
      />
    );
    const added = screen.getByPlaceholderText('e.g. /home/user/projects');
    fireEvent.change(added, { target: { value: '/srv/nihon' } });
    fireEvent.keyDown(added, { key: 'Enter', isComposing: true });

    fireEvent.click(screen.getByRole('button', { name: 'Edit /srv/a' }));
    const edited = screen.getByRole('textbox', { name: 'Edit /srv/a' });
    fireEvent.change(edited, { target: { value: '/srv/nihon' } });
    fireEvent.keyDown(edited, { key: 'Enter', isComposing: true });
    fireEvent.keyDown(edited, { key: 'Escape', isComposing: true });

    expect(onChange).not.toHaveBeenCalled();
    expect(edited).toBeInTheDocument();
  });

  it('names every control after the path it changes', () => {
    render(
      <ToolParameterField
        toolName="read_file"
        descriptor={{ name: 'allowedPaths', label: 'Allowed', type: 'path_list', required: false }}
        value={[
          { path: '/srv/a', enabled: true },
          { path: '/srv/b', enabled: false },
        ]}
        onChange={jest.fn()}
        disabled={false}
      />
    );

    const namesOf = (role: 'checkbox' | 'button') =>
      screen
        .getAllByRole(role)
        .map((control) => control.getAttribute('aria-label') ?? control.textContent);
    expect(namesOf('checkbox')).toEqual(['/srv/a', '/srv/b']);
    expect(namesOf('button')).toEqual([
      'Add',
      'Edit /srv/a',
      'Delete /srv/a',
      'Edit /srv/b',
      'Delete /srv/b',
    ]);
  });
});
