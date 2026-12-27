import { LocalStorageKeys } from 'librechat-data-provider';
import type { TEphemeralAgent } from 'librechat-data-provider';

/** Whether skills are on or off in a conversation, as last set there. Unlike the other tool
 *  toggles it does not expire: skills start on, so a forgotten value would undo a switch-off. */
export function getSkillsToggle(conversationId: string): boolean | undefined {
  try {
    const value: unknown = JSON.parse(
      localStorage.getItem(`${LocalStorageKeys.LAST_SKILLS_TOGGLE_}${conversationId}`) ?? 'null',
    );
    return typeof value === 'boolean' ? value : undefined;
  } catch {
    return undefined;
  }
}

/** The tools sent with a message come back when its reply ends. Skills switched on or off
 *  meanwhile stay as the user set them. */
export function withSkillsToggle(
  conversationId: string,
  agent: TEphemeralAgent | null | undefined,
): TEphemeralAgent | null | undefined {
  const skills = getSkillsToggle(conversationId);
  return agent == null || skills == null || skills === agent.skills ? agent : { ...agent, skills };
}
