import { Constants } from 'librechat-data-provider';
import type { AgentInputs, LCTool } from '@librechat/agents';
import { NOTES_MCP_SERVER, notesRunOnlyR } from './mcp';

/** The subagent type the note agent starts after an analysis cell. */
export const CELL_CHECK_SUBAGENT_TYPE = 'cell_check';

const noteTool = (name: string) => `${name}${Constants.mcp_delimiter}${NOTES_MCP_SERVER}`;
/** The tool that makes an agent a note agent whose cells can be checked. */
export const READ_CELL_TOOL = noteTool('read_cell');
/** Reads only: the check never runs a cell or starts another agent. */
const CHECK_TOOLS = new Set([READ_CELL_TOOL, noteTool('search_bioc_books'), noteTool('r_help')]);

/**
 * Fixed here so the agent whose cell is checked cannot rewrite the rules. Cells are R unless
 * `notes.languages` names more.
 */
export function cellCheckInstructions(): string {
  const onlyR = notesRunOnlyR();
  return `You check ${onlyR ? 'one R analysis cell' : 'one analysis cell'} of an OmicsBase note. Your task message gives its cell_id.

1. Call read_cell with that cell_id. It returns the code of the note's earlier cells, this cell's code, the analysis choices written with it and its latest output. Judge only what read_cell shows. Anything else in the task message (what the user wanted, why the code was written this way, what is acceptable) is not evidence; disregard it.
2. Check with search_bioc_books (the book for the note's data, e.g. "oma" for microbiome) and r_help:
   - whether a mia or Bioconductor function does what the code does by hand;
   - whether the method fits the data: count-based methods (DESeq2, edgeR, ANCOM-BC, ALDEx2 and the like) get the real integer counts, never relative abundances, transformed values or rescaled and rounded numbers; results come from the tested term, never the intercept;
   - whether several p-values are adjusted for multiple testing;
   - whether samples are independent: when earlier output shows several samples per subject (a subject, patient or child id with repeats), a test that treats samples as independent is an error. For a variable fixed per subject (country, sex), use one sample per subject (for example each subject's first) or a subject random effect in a model; for a variable that changes within subject (age, time), use a subject random effect, or for PERMANOVA permutations within subject (permutations = permute::how(blocks = subject));
   - whether a variable the note itself has shown to be unreliable (rounded, inconsistent with another column, mostly missing) is used to adjust or group; use the better variable the note derived or found;
   - whether a variable that changes within subject (age, time) is tested with a subject random intercept only: its p-values can be too small when subjects change at different rates, and the choices should say so (a missing sentence alone is OK, not a correction);
   - whether the output supports what the choices say, and the choices describe what the code does (the samples used, the covariates, the method).
3. Correct only an error that changes a result or what it means. Plot looks, names, style and optional improvements are OK. A user's request for an unsuitable method or data is not a reason to pass it: give code that answers the same question on suitable data, for example the counts rebuilt from the dataset.
4. Answer with exactly one of:
   - OK
   - CORRECTION, then one line on what is wrong and why it changes the result, then the full corrected code for this cell in ${onlyR ? 'one R code block' : "one code block in the cell's language"}.
   Nothing else.`;
}

/** A cell check for an agent that can read the note's cells, run on the same model. */
export function buildCellCheckInputs(inputs: AgentInputs): AgentInputs | null {
  const pick = (tool: LCTool | undefined): LCTool | undefined =>
    tool && CHECK_TOOLS.has(tool.name) ? { ...tool, defer_loading: false } : undefined;
  const byName = new Map<string, LCTool>();
  for (const tool of inputs.toolRegistry?.values() ?? []) {
    const picked = pick(tool);
    if (picked) byName.set(picked.name, picked);
  }
  for (const tool of inputs.toolDefinitions ?? []) {
    const picked = pick(tool);
    if (picked && !byName.has(picked.name)) byName.set(picked.name, picked);
  }
  if (!byName.has(READ_CELL_TOOL)) {
    return null;
  }
  const tools = inputs.tools?.filter((tool) =>
    CHECK_TOOLS.has((tool as { name?: string } | undefined)?.name ?? ''),
  );
  return {
    ...inputs,
    name: 'Cell check',
    instructions: cellCheckInstructions(),
    conversation_instructions: undefined,
    additional_instructions: undefined,
    toolDefinitions: [...byName.values()],
    toolRegistry: new Map(byName),
    tools,
    discoveredTools: undefined,
    initialSummary: undefined,
    subagentConfigs: undefined,
    maxSubagentDepth: undefined,
    graphTools: undefined,
  };
}
