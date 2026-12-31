/** Multi-line constructs, so a wrong carried highlighter state shows as wrong colours. */
export function typescriptSource(label: string, repeats: number): string {
  return Array.from({ length: repeats }, () =>
    [
      `const ${label} = 1;`,
      'const text = `first',
      `second \${${label} + 1}`,
      'third`;',
      '/* a comment',
      '   over lines */',
      `function ${label}(x: number): string {`,
      `  return \`\${x}\`;`,
      '}',
      '',
    ].join('\n')
  ).join('\n');
}
