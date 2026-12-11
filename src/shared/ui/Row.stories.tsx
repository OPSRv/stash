import type { Meta, StoryObj } from '@storybook/react-vite';
import { Row } from './Row';
import { IconButton } from './IconButton';
import { Badge } from './Badge';
import { DocumentIcon, EyeIcon, ExternalIcon, NoteIcon, PinIcon, TrashIcon } from './icons';

const meta = {
  title: 'Surfaces/Row',
  component: Row,
  tags: ['autodocs'],
  parameters: { surface: 'pane' },
  argTypes: {
    active: { control: 'boolean' },
    pinned: { control: 'boolean' },
    selected: { control: 'boolean' },
    stackActions: { control: 'boolean' },
  },
  args: {
    primary: 'Rust cheatsheet',
    secondary: '12 notes · updated 2 h ago',
  },
} satisfies Meta<typeof Row>;

export default meta;
type Story = StoryObj<typeof meta>;

const Stage = ({ children }: { children: React.ReactNode }) => (
  <div className="pane rounded-xl py-2" style={{ width: 420 }}>
    {children}
  </div>
);

export const Default: Story = {
  render: (args) => (
    <Stage>
      <Row {...args} />
    </Stage>
  ),
};

export const WithIcon: Story = {
  render: (args) => (
    <Stage>
      <Row {...args} icon={<DocumentIcon size={14} />} />
    </Stage>
  ),
};

export const WithActionsAndMeta: Story = {
  render: (args) => (
    <Stage>
      <Row
        {...args}
        icon={<DocumentIcon size={14} />}
        meta={<Badge tone="success">saved</Badge>}
        actions={
          <>
            <IconButton title="Pin" onClick={() => {}}><PinIcon size={12} /></IconButton>
            <IconButton title="Delete" tone="danger" onClick={() => {}}><TrashIcon size={12} /></IconButton>
          </>
        }
      />
    </Stage>
  ),
};

export const States: Story = {
  render: (args) => (
    <Stage>
      <Row {...args} primary="Default" />
      <Row {...args} primary="Selected" selected />
      <Row {...args} primary="Active" active />
      <Row {...args} primary="Pinned" pinned icon={<PinIcon size={12} />} />
    </Stage>
  ),
};

/** `stackActions`: on a coarse pointer (emulate a touch phone in the
 *  viewport toolbar) inside a compact container (< 672 px) the actions
 *  drop to a second line under the text; the timestamp stays on the first
 *  line. With a mouse — or in a wide container — it is the regular row. */
export const StackedActions: Story = {
  args: { stackActions: true, primary: 'https://example.com/a/rather/long/clipboard/entry' },
  render: (args) => (
    <div className="@container pane rounded-xl py-2" style={{ width: 390 }}>
      <Row
        {...args}
        secondary={undefined}
        icon={<DocumentIcon size={14} />}
        meta={<span className="t-tertiary text-meta font-mono">2m</span>}
        actions={
          <>
            <IconButton title="Reveal" onClick={() => {}}><EyeIcon size={14} /></IconButton>
            <IconButton title="Open" onClick={() => {}}><ExternalIcon size={14} /></IconButton>
            <IconButton title="Save to notes" onClick={() => {}}><NoteIcon size={14} /></IconButton>
            <IconButton title="Pin" onClick={() => {}}><PinIcon size={14} /></IconButton>
            <IconButton title="Delete" tone="danger" onClick={() => {}}><TrashIcon size={14} /></IconButton>
          </>
        }
      />
    </div>
  ),
};
