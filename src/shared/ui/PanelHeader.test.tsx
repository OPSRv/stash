import { render, screen } from '@testing-library/react';
import { describe, expect, it } from 'vitest';
import { PanelHeader } from './PanelHeader';

describe('PanelHeader', () => {
  it('renders title, description, icon, and trailing slot', () => {
    render(
      <PanelHeader
        icon={<svg data-testid="icon" />}
        title="Caches"
        description="Long description"
        trailing={<button>Refresh</button>}
      />,
    );
    expect(screen.getByText('Caches')).toBeInTheDocument();
    expect(screen.getByText('Long description')).toBeInTheDocument();
    expect(screen.getByTestId('icon')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Refresh' })).toBeInTheDocument();
  });

  it('works without description or trailing', () => {
    render(<PanelHeader icon={null} title="Solo" />);
    expect(screen.getByText('Solo')).toBeInTheDocument();
  });
});
