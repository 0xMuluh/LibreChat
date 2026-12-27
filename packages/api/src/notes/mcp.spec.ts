import {
  bindNoteThread,
  setNotesConfig,
  isNamedNoteTool,
  isAgentReviewTool,
  reviewLimits,
  withCellLanguage,
  isNoteBoundServer,
  isNoteBoundServerTool,
} from './mcp';

const cellInput = {
  type: 'object',
  properties: { code: { type: 'string' }, thread_id: { type: 'string' } },
  required: ['code'],
};

afterEach(() => setNotesConfig(undefined));

test('an add-on server binds the tools whose input has a thread_id', () => {
  setNotesConfig({ languages: ['r'], boundServers: ['scverse'] });
  const input = { code: 'x = 1', thread_id: 'model-selected' };
  expect(isNoteBoundServer('scverse')).toBe(true);
  expect(bindNoteThread('scverse', 'run_python', input, 'host-chat', cellInput)).toEqual({
    code: 'x = 1',
    thread_id: 'host-chat',
  });
  expect(bindNoteThread('scverse', 'run_python', { code: 'x' }, 'host-chat', cellInput)).toEqual({
    code: 'x',
    thread_id: 'host-chat',
  });
  const noThread = { type: 'object', properties: { query: { type: 'string' } } };
  expect(bindNoteThread('scverse', 'search', { query: 'a' }, 'host-chat', noThread)).toEqual({
    query: 'a',
  });
  expect(bindNoteThread('another', 'run_python', input, 'host-chat', cellInput)).toBe(input);
});

test('a note-bound server refuses a call with an unread schema or without a note', () => {
  setNotesConfig({ languages: ['r'], boundServers: ['scverse'] });
  const input = { code: 'x = 1', thread_id: 'model-selected' };
  const noThread = { type: 'object', properties: { query: { type: 'string' } } };
  expect(() => bindNoteThread('scverse', 'run_python', input, 'host-chat')).toThrow(
    'run_python is refused: its input schema could not be read.',
  );
  expect(() => bindNoteThread('scverse', 'search', { query: 'a' }, 'host-chat')).toThrow(
    'search is refused: its input schema could not be read.',
  );
  expect(() => bindNoteThread('scverse', 'run_python', input, '', cellInput)).toThrow(
    'run_python acts on a note, and this request belongs to none.',
  );
  expect(() => bindNoteThread('scverse', 'run_python', { code: 'x' }, null, cellInput)).toThrow();
  expect(bindNoteThread('scverse', 'search', { query: 'a' }, null, noThread)).toEqual({
    query: 'a',
  });
  expect(bindNoteThread('another', 'run_python', input, null)).toBe(input);
});

test('a note-bound server tool needs a note when its schema has a thread_id or is unread', () => {
  setNotesConfig({ languages: ['r'], boundServers: ['scverse'] });
  const noThread = { type: 'object', properties: { query: { type: 'string' } } };
  expect(isNoteBoundServerTool('scverse', cellInput)).toBe(true);
  expect(isNoteBoundServerTool('scverse')).toBe(true);
  expect(isNoteBoundServerTool('scverse', noThread)).toBe(false);
  expect(isNoteBoundServerTool('another', cellInput)).toBe(false);
  expect(isNoteBoundServerTool('another')).toBe(false);
});

test('no server is bound beyond the note tools by default', () => {
  const input = { code: 'x = 1', thread_id: 'model-selected' };
  expect(isNoteBoundServer('scverse')).toBe(false);
  expect(bindNoteThread('scverse', 'run_python', input, 'host-chat', cellInput)).toBe(input);
  expect(bindNoteThread('notethreads', 'execute_r_cell', input, 'host-chat')).toEqual({
    code: 'x = 1',
    thread_id: 'host-chat',
  });
});

test('the notes server binds every tool with a thread_id, with no configuration', () => {
  // An add-on tool on the engine, such as storage, must never act on a note the model names.
  const stageOut = {
    type: 'object',
    properties: {
      place: { type: 'string' },
      path: { type: 'string' },
      thread_id: { type: 'string' },
    },
  };
  const otherNote = { place: 'results', path: 'counts.csv', thread_id: 'note-b' };
  expect(isNoteBoundServer('notethreads')).toBe(true);
  expect(isNoteBoundServerTool('notethreads', stageOut)).toBe(true);
  expect(bindNoteThread('notethreads', 'stage_out', otherNote, 'note-a', stageOut)).toEqual({
    place: 'results',
    path: 'counts.csv',
    thread_id: 'note-a',
  });
  expect(() => bindNoteThread('notethreads', 'stage_out', otherNote, 'note-a')).toThrow(
    'stage_out is refused: its input schema could not be read.',
  );
  expect(() => bindNoteThread('notethreads', 'stage_out', otherNote, '', stageOut)).toThrow(
    'stage_out acts on a note, and this request belongs to none.',
  );
  const noThread = { type: 'object', properties: { topic: { type: 'string' } } };
  expect(bindNoteThread('notethreads', 'r_help', { topic: 'lm' }, 'note-a', noThread)).toEqual({
    topic: 'lm',
  });
});

test('a note the model names is never used when the request belongs to none', () => {
  const input = { query: 'limma', thread_id: 'note-b' };
  expect(bindNoteThread('notethreads', 'search_literature', input, '')).toEqual({
    query: 'limma',
    thread_id: '',
  });
  // Left out, the engine would use its default note, which is one folder for everybody.
  expect(bindNoteThread('notethreads', 'execute_r_cell', undefined, null)).toEqual({
    thread_id: '',
  });
});

test('the core note tools are the named ones', () => {
  expect(isNamedNoteTool('notethreads', 'execute_r_cell')).toBe(true);
  expect(isNamedNoteTool('notethreads', 'search_literature')).toBe(true);
  expect(isNamedNoteTool('notethreads', 'stage_out')).toBe(false);
  expect(isNamedNoteTool('scverse', 'execute_r_cell')).toBe(false);
});

test.each(['start_code_review', 'read_review_file', 'add_review_comments'])(
  '%s is answered by OmicsBase and bound to the note',
  (tool) => {
    expect(isNamedNoteTool('notethreads', tool)).toBe(true);
    expect(isAgentReviewTool('notethreads', tool)).toBe(true);
    expect(isAgentReviewTool('scverse', tool)).toBe(false);
    expect(bindNoteThread('notethreads', tool, { thread_id: 'note-b' }, 'note-a')).toEqual({
      thread_id: 'note-a',
    });
  },
);

test('code reviews have limits also when the configuration names none', () => {
  expect(reviewLimits()).toMatchObject({ enabled: true, maxFiles: 60 });
  setNotesConfig({
    languages: ['r'],
    boundServers: [],
    reviews: { ...reviewLimits(), maxFiles: 5 },
  });
  expect(reviewLimits().maxFiles).toBe(5);
});

test('the cell tool input is unchanged while notes run only R', () => {
  expect(withCellLanguage('notethreads', 'execute_r_cell', cellInput)).toBe(cellInput);
  setNotesConfig({ languages: ['r'], boundServers: [] });
  expect(withCellLanguage('notethreads', 'execute_r_cell', cellInput)).toBe(cellInput);
});

test('the cell tool offers the configured languages, and no other tool changes', () => {
  setNotesConfig({ languages: ['r', 'python'], boundServers: [] });
  expect(withCellLanguage('notethreads', 'execute_r_cell', cellInput)).toEqual({
    ...cellInput,
    properties: {
      ...cellInput.properties,
      language: {
        type: 'string',
        enum: ['r', 'python'],
        description: 'The language the code is written in; r when left out.',
      },
    },
  });
  expect(withCellLanguage('notethreads', 'read_cell', cellInput)).toBe(cellInput);
  expect(withCellLanguage('another', 'execute_r_cell', cellInput)).toBe(cellInput);
});
