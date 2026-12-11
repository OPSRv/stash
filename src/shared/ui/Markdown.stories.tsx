import type { Meta, StoryObj } from '@storybook/react-vite';
import { Markdown } from './Markdown';

const meta = {
  title: 'Typography/Markdown',
  component: Markdown,
  tags: ['autodocs'],
  parameters: { surface: 'pane' },
} satisfies Meta<typeof Markdown>;

export default meta;
type Story = StoryObj<typeof meta>;

const Stage = ({ children }: { children: React.ReactNode }) => (
  <div style={{ width: 560 }}>{children}</div>
);

const richSample = `# Heading

A paragraph with **bold**, *italic* and \`inline code\`. Also a link: [Tauri](https://tauri.app).

- item one
- item **two** with emphasis
- item three

1. numbered
2. list

> A blockquote for illustration.

| Column | Value |
| --- | --- |
| Rust  | 🦀 |
| TypeScript | 📘 |

\`\`\`ts
export const greet = (name: string): string => \`Hello, \${name}!\`;
\`\`\`

\`\`\`rust
fn main() {
    println!("Hello, stash!");
}
\`\`\`
`;

export const Rich: Story = {
  render: () => (
    <Stage>
      <Markdown source={richSample} />
    </Stage>
  ),
};

export const PlainParagraph: Story = {
  render: () => (
    <Stage>
      <Markdown source="Just a single paragraph with no formatting." />
    </Stage>
  ),
};

export const Checklist: Story = {
  render: () => (
    <Stage>
      <Markdown
        source={`Tasks for today:\n\n- [x] write the story\n- [ ] update the docs\n- [ ] run the storybook build`}
      />
    </Stage>
  ),
};

export const CodeHeavy: Story = {
  render: () => (
    <Stage>
      <Markdown
        source={"bash example:\n\n```bash\nnpm run build-storybook\n```\n\nand JSON:\n\n```json\n{\n  \"name\": \"stash\",\n  \"version\": \"0.1.0\"\n}\n```\n"}
      />
    </Stage>
  ),
};

export const Links: Story = {
  render: () => (
    <Stage>
      <Markdown
        source={`Inline links in a note: [Tauri docs](https://tauri.app/v2/guide), [React](https://react.dev) and [Vitest](https://vitest.dev/guide/cli.html).

Autolink right in prose: https://example.com/docs?x=1.

[js](javascript:alert(1)) stays without an href — XSS schemes are sanitised.`}
      />
    </Stage>
  ),
};
