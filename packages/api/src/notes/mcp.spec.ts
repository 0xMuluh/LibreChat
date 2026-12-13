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

test('an add-on server never gets a thread the model chose, even when its schema is unread', () => {
  setNotesConfig({ languages: ['r'], boundServers: ['scverse'] });
  const input = { code: 'x = 1', thread_id: 'model-selected' };
  expect(bindNoteThread('scverse', 'run_python', input, 'host-chat')).toEqual({
    code: 'x = 1',
    thread_id: 'host-chat',
  });
  expect(bindNoteThread('scverse', 'run_python', { code: 'x = 1' }, 'host-chat')).toEqual({
    code: 'x = 1',
  });
  expect(() => bindNoteThread('scverse', 'run_python', input, '', cellInput)).toThrow(
    'run_python acts on a note, and this request belongs to none.',
  );
  expect(() => bindNoteThread('scverse', 'run_python', { code: 'x' }, null, cellInput)).toThrow();
  expect(bindNoteThread('scverse', 'search', { query: 'a' }, null)).toEqual({ query: 'a' });
});

test('a tool of a note-bound server acts on a note by its schema or a thread_id it is sent', () => {
  setNotesConfig({ languages: ['r'], boundServers: ['scverse'] });
  const noThread = { type: 'object', properties: { query: { type: 'string' } } };
  expect(isNoteBoundServerTool('scverse', {}, cellInput)).toBe(true);
  expect(isNoteBoundServerTool('scverse', { thread_id: 'x' }, noThread)).toBe(true);
  expect(isNoteBoundServerTool('scverse', { thread_id: 'x' })).toBe(true);
  expect(isNoteBoundServerTool('scverse', { query: 'a' }, noThread)).toBe(false);
  expect(isNoteBoundServerTool('another', { thread_id: 'x' }, cellInput)).toBe(false);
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
