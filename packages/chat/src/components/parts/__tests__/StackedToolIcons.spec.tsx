/**
 * @jest-environment jsdom
 */
import { Constants } from 'librechat-data-provider';
import { render, screen } from '@testing-library/react';
import StackedToolIcons from '../StackedToolIcons';

const SERVERS = ['weather'];

describe('shared header glyphs', () => {
  it('keeps MCP identity alongside a subagent and owned search sites', () => {
    const { container } = render(
      <StackedToolIcons
        mcpServerNames={SERVERS}
        toolNames={[
          `forecast${Constants.mcp_delimiter}weather`,
          `conditions${Constants.mcp_delimiter}weather`,
          String(Constants.SUBAGENT),
          'web_search',
        ]}
        mcpIconMap={new Map([['weather', 'https://example.com/weather.svg']])}
        sourceDomains={['source.example']}
        maxIcons={4}
      />,
    );
    expect(container.querySelector('img')).toHaveAttribute(
      'src',
      'https://example.com/weather.svg',
    );
    expect(screen.getByRole('img', { name: 'source.example', hidden: true })).toBeInTheDocument();
    expect(container.querySelector('.lucide-users')).not.toBeNull();
    expect(container.querySelector('.lucide-globe')).toBeNull();
  });

  it.each(['failed', 'cancelled'] as const)(
    'lets %s replace identity without animating',
    (status) => {
      const { container } = render(
        <StackedToolIcons
          mcpServerNames={SERVERS}
          toolNames={['web_search']}
          sourceDomains={['source.example']}
          status={status}
          isAnimating
        />,
      );
      expect(container.querySelector('img, [role="img"]')).toBeNull();
      expect(container.querySelector('.animate-pulse')).toBeNull();
      expect(
        container.querySelector(status === 'failed' ? '.lucide-circle-x' : '.lucide-x'),
      ).not.toBeNull();
    },
  );

  it.each([
    ['create_file', 'lucide-file-plus-2'],
    ['edit_file', 'lucide-file-pen-line'],
  ])('renders %s with the same glyph as its file row', (name, glyph) => {
    const { container } = render(<StackedToolIcons mcpServerNames={SERVERS} toolNames={[name]} />);
    expect(container.querySelector(`.${glyph}`)).not.toBeNull();
    expect(container.querySelector('.lucide-wrench')).toBeNull();
  });

  it('retains a bounded stack and overflow count', () => {
    const { container } = render(
      <StackedToolIcons
        mcpServerNames={SERVERS}
        toolNames={['web_search', 'read_file']}
        sourceDomains={['one.example', 'two.example']}
        maxIcons={2}
      />,
    );
    expect(screen.getAllByRole('img', { hidden: true })).toHaveLength(2);
    expect(screen.getByText('+1')).toBeInTheDocument();
  });
});
