import {
  bindNoteThread,
  setNotesConfig,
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
