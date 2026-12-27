import { LocalStorageKeys } from 'librechat-data-provider';
import { getSkillsToggle, withSkillsToggle } from '../skillsToggle';

const store = (value: string) =>
  localStorage.setItem(`${LocalStorageKeys.LAST_SKILLS_TOGGLE_}note`, value);

describe('skills toggle of a conversation', () => {
  beforeEach(() => localStorage.clear());

  it('is unknown until it is set', () => {
    expect(getSkillsToggle('note')).toBeUndefined();
    store('not json');
    expect(getSkillsToggle('note')).toBeUndefined();
  });

  it('keeps a switch-off made while the reply was running', () => {
    store('false');
    expect(withSkillsToggle('note', { mcp: ['notethreads'], skills: true })).toEqual({
      mcp: ['notethreads'],
      skills: false,
    });
  });

  it('leaves the tools of the message as they are otherwise', () => {
    const agent = { mcp: ['notethreads'], skills: true };
    expect(withSkillsToggle('note', agent)).toBe(agent);
    store('true');
    expect(withSkillsToggle('note', agent)).toBe(agent);
    expect(withSkillsToggle('note', null)).toBeNull();
  });
});
