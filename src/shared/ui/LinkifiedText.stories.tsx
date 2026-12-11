import type { Meta, StoryObj } from '@storybook/react-vite';
import { LinkifiedText } from './LinkifiedText';

const meta = {
  title: 'Typography/LinkifiedText',
  component: LinkifiedText,
  tags: ['autodocs'],
  parameters: { surface: 'pane' },
} satisfies Meta<typeof LinkifiedText>;

export default meta;
type Story = StoryObj<typeof meta>;

const Stage = ({ children }: { children: React.ReactNode }) => (
  <div style={{ width: 420 }}>{children}</div>
);

export const PlainText: Story = {
  render: () => (
    <Stage>
      <LinkifiedText content="Plain text without links. Several lines, with line breaks\n— second line here." />
    </Stage>
  ),
};

export const SingleUrl: Story = {
  render: () => (
    <Stage>
      <LinkifiedText content="Docs here: https://tauri.app/v2/guide — opens in the browser." />
    </Stage>
  ),
};

export const MultipleUrls: Story = {
  render: () => (
    <Stage>
      <LinkifiedText
        content={`Useful resources:\n- https://react.dev\n- www.tauri.app/reference\n- https://vitest.dev/guide/cli.html?query=run#run.`}
      />
    </Stage>
  ),
};

export const MessyPunctuation: Story = {
  render: () => (
    <Stage>
      <LinkifiedText content="Take a look (https://example.com/path), or www.stash.dev." />
    </Stage>
  ),
};
