import type { Meta, StoryObj } from '@storybook/react-vite';
import { useState } from 'react';
import { TabButton } from './TabButton';
import { NoteIcon, SearchIcon, TranslateIcon } from './icons';

const meta = {
  title: 'Primitives/TabButton',
  component: TabButton,
  tags: ['autodocs'],
} satisfies Meta<typeof TabButton>;

export default meta;
type Story = StoryObj<typeof meta>;

export const Row: Story = {
  render: () => {
    const Demo = () => {
      const [active, setActive] = useState('notes');
      const tabs = [
        { id: 'notes', label: 'Notes', icon: <NoteIcon size={12} />  },
        { id: 'search', label: 'Search', icon: <SearchIcon size={12} />  },
        { id: 'translator', label: 'Translator', icon: <TranslateIcon size={12} />  },
      ];
      return (
        <div role="tablist" className="sb-row">
          {tabs.map((t) => (
            <TabButton
              key={t.id}
              label={t.label}
              icon={t.icon}
              active={active === t.id}
              onClick={() => setActive(t.id)}
            />
          ))}
        </div>
      );
    };
    return <Demo />;
  },
};

// With icons present, inactive tabs are icon-only round buttons (title in
// the hover tooltip) and the active tab expands to icon + label. This is
// the floating pill nav used by the popup header.
export const WithIcons: Story = {
  render: () => {
    const Demo = () => {
      const [active, setActive] = useState('search');
      const tabs = [
        { id: 'notes', label: 'Notes', icon: <NoteIcon size={12} />  },
        { id: 'search', label: 'Search', icon: <SearchIcon size={12} />  },
        { id: 'translator', label: 'Translator', icon: <TranslateIcon size={12} />  },
      ];
      return (
        <div role="tablist" className="sb-row">
          {tabs.map((t) => (
            <TabButton
              key={t.id}
              label={t.label}
              icon={t.icon}
              active={active === t.id}
              onClick={() => setActive(t.id)}
            />
          ))}
        </div>
      );
    };
    return <Demo />;
  },
};

// As rendered in the popup header: the active tab sits on the solid accent
// pill that PopupShell slides between tabs, with `--accent-fg` ink.
export const OnActivePill: Story = {
  render: () => (
    <div role="tablist" className="sb-row rounded-full p-1.5 [background:var(--bg-pane)]">
      <TabButton label="Notes" icon={<NoteIcon size={12} />} active={false} onClick={() => {}} />
      <span className="inline-flex rounded-full [background:var(--stash-accent)]">
        <TabButton label="Search" icon={<SearchIcon size={12} />} active onClick={() => {}} />
      </span>
      <TabButton
        label="Translator"
        icon={<TranslateIcon size={12} />}
        active={false}
        onClick={() => {}}
      />
    </div>
  ),
};

// Text-only tabs — no icon, just the label.
export const LabelOnly: Story = {
  render: () => {
    const Demo = () => {
      const [active, setActive] = useState('b');
      const tabs = [
        { id: 'a', label: 'Alpha'  },
        { id: 'b', label: 'Bravo'  },
        { id: 'c', label: 'Charlie'  },
      ];
      return (
        <div role="tablist" className="sb-row">
          {tabs.map((t) => (
            <TabButton
              key={t.id}
              label={t.label}
              active={active === t.id}
              onClick={() => setActive(t.id)}
            />
          ))}
        </div>
      );
    };
    return <Demo />;
  },
};
