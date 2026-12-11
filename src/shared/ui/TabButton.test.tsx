import { render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { describe, it, expect, vi } from 'vitest';
import { TabButton } from './TabButton';

const ICON = <span data-testid="icon" />;

describe('TabButton', () => {
  it('renders an inactive tab with an icon as icon-only, label as accessible name', () => {
    // Floating pill nav: inactive tabs collapse to a round icon button; the
    // title stays reachable via aria-label and the hover tooltip.
    render(<TabButton label="Clipboard" icon={ICON} active={false} onClick={() => {}} />);
    expect(screen.getByRole('button', { name: 'Clipboard' })).toBeInTheDocument();
    expect(screen.getByTestId('icon')).toBeInTheDocument();
    expect(screen.queryByText('Clipboard', { selector: 'button span' })).not.toBeInTheDocument();
  });

  it('shows the label for an inactive tab without an icon', () => {
    render(<TabButton label="Clipboard" active={false} onClick={() => {}} />);
    expect(screen.getByText('Clipboard', { selector: 'button span' })).toBeVisible();
  });

  it('renders the label for an active tab', () => {
    render(<TabButton label="Clipboard" icon={ICON} active onClick={() => {}} />);
    expect(screen.getByText('Clipboard', { selector: 'button span' })).toBeVisible();
  });

  it('calls onClick when clicked', async () => {
    const user = userEvent.setup();
    const onClick = vi.fn();
    render(<TabButton label="Downloads" active={false} onClick={onClick} />);

    await user.click(screen.getByRole('button', { name: /Downloads/ }));
    expect(onClick).toHaveBeenCalledTimes(1);
  });

  it('marks active state via aria-current="true"', () => {
    render(<TabButton label="Clipboard" active onClick={() => {}} />);
    expect(screen.getByRole('button', { name: /Clipboard/ })).toHaveAttribute('aria-current', 'true');
  });

  it('omits aria-current when inactive', () => {
    render(<TabButton label="Clipboard" active={false} onClick={() => {}} />);
    expect(screen.getByRole('button', { name: /Clipboard/ })).not.toHaveAttribute('aria-current');
  });
});
