/** @jest-environment jsdom */
import { render } from '@testing-library/react';
import type { ValidSource } from 'librechat-data-provider';
import Favicon, { StackedFavicons } from '../Favicon';

const sources = ['a', 'b', 'c', 'd', 'e'].map(
  (name) => ({ link: `https://www.${name}.example.com/page`, title: name }) as ValidSource,
);

const domains = (container: HTMLElement) =>
  [...container.querySelectorAll('[role="img"]')].map((icon) => icon.getAttribute('aria-label'));

describe('Favicon', () => {
  it('draws the first letter of the domain and loads nothing', () => {
    const { container } = render(<Favicon domain="bioconductor.org" className="rounded-sm" />);
    const icon = container.querySelector('[role="img"]');
    expect(icon?.getAttribute('aria-label')).toBe('bioconductor.org');
    expect(icon?.textContent).toBe('B');
    expect(icon?.getAttribute('class')).toContain('rounded-sm');
    expect(container.querySelector('img, image, [src], [href]')).toBeNull();
  });
});

describe('StackedFavicons', () => {
  it('shows the first three sources by default, each by its domain', () => {
    const { container } = render(<StackedFavicons sources={sources} />);
    expect(domains(container)).toEqual(['a.example.com', 'b.example.com', 'c.example.com']);
  });

  it('takes the last sources for a negative start, and a given range otherwise', () => {
    const last = render(<StackedFavicons sources={sources} start={-2} />);
    expect(domains(last.container)).toEqual(['d.example.com', 'e.example.com']);
    last.unmount();

    const range = render(<StackedFavicons sources={sources} start={1} end={2} />);
    expect(domains(range.container)).toEqual(['b.example.com']);
  });
});
