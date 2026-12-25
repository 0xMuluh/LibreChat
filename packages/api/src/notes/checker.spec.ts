import type { AgentInputs, LCTool } from '@librechat/agents';
import { buildCellCheckInputs, cellCheckInstructions, READ_CELL_TOOL } from './checker';
import { setNotesConfig } from './mcp';

afterEach(() => setNotesConfig(undefined));

test('the cell check reads and corrects R while notes run only R', () => {
  const instructions = cellCheckInstructions();
  expect(instructions).toMatch(/^You check one R analysis cell of an OmicsBase note\. /);
  expect(instructions).toMatch(/for this cell in one R code block\.\n {3}Nothing else\.$/);
  expect(instructions).not.toContain("the cell's language");
  setNotesConfig({ languages: ['r'], boundServers: ['scverse'] });
  expect(cellCheckInstructions()).toBe(instructions);
});

test("the cell check asks for code in the cell's language when notes run more", () => {
  setNotesConfig({ languages: ['r', 'python'], boundServers: [] });
  const instructions = cellCheckInstructions();
  expect(instructions).toMatch(/^You check one analysis cell of an OmicsBase note\. /);
  expect(instructions).toContain("for this cell in one code block in the cell's language.");
  expect(instructions).not.toContain('one R code block');
});

test('the cell check takes no instructions from the agent whose cell it checks', () => {
  const check = buildCellCheckInputs({
    agentId: 'agent_1',
    instructions: 'Agent rules',
    conversation_instructions: 'Rules kept for the conversation',
    additional_instructions: 'Rules for this turn',
    toolDefinitions: [{ name: READ_CELL_TOOL } as LCTool],
  } as AgentInputs);
  expect(check).toMatchObject({ instructions: cellCheckInstructions() });
  expect(check?.conversation_instructions).toBeUndefined();
  expect(check?.additional_instructions).toBeUndefined();
});
