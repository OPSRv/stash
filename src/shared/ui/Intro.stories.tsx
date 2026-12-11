import type { Meta, StoryObj } from '@storybook/react-vite';

const meta = {
  title: 'Intro',
  tags: ['autodocs'],
  parameters: { layout: 'centered', surface: 'plain' },
} satisfies Meta;

export default meta;
type Story = StoryObj;

export const Welcome: Story = {
  render: () => (
    <div className="pane rounded-xl p-6" style={{ maxWidth: 560 }}>
      <div className="t-primary text-heading font-semibold mb-2">Stash UI</div>
      <p className="t-secondary text-body mb-3">
        A live collection of the primitives from <code>src/shared/ui/</code>. The only place where
        you can view them without the Tauri popup.
      </p>
      <ul className="t-secondary text-body" style={{ paddingLeft: 18, listStyle: 'disc' }}>
        <li>
          <b>Theme</b> — toolbar switch (<code>dark</code> / <code>light</code>). Fully mirrors
          the <code>html.light</code> class from <code>tokens.css</code>.
        </li>
        <li>
          <b>Accent</b> — the toolbar updates <code>--stash-accent-rgb</code>; every call to{' '}
          <code>accent(α)</code> is recoloured immediately.
        </li>
        <li>
          <b>Scene</b> — the pane renders over a realistic background because the real popup is translucent.
        </li>
      </ul>
      <p className="t-tertiary text-meta mt-4">
        A new primitive in <code>shared/ui/</code> → add a sibling <code>Foo.stories.tsx</code>.
      </p>
    </div>
  ),
};
