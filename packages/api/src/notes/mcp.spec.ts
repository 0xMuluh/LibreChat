import { bindNoteThread, isNoteBoundServer, setNotesConfig, withCellLanguage } from './mcp';

const cellInput = {
  type: 'object',
  properties: { code: { type: 'string' }, thread_id: { type: 'string' } },
  required: ['code'],
};

afterEach(() => setNotesConfig(undefined));

test('an add-on server binds only the tools whose input has a thread_id', () => {
  setNotesConfig({ languages: ['r'], boundServers: ['scverse'] });
  const input = { code: 'x = 1', thread_id: 'model-selected' };
  expect(isNoteBoundServer('scverse')).toBe(true);
  expect(bindNoteThread('scverse', 'run_python', input, 'host-chat', cellInput)).toEqual({
    code: 'x = 1',
    thread_id: 'host-chat',
  });
  const noThread = { type: 'object', properties: { query: { type: 'string' } } };
  expect(bindNoteThread('scverse', 'search', { query: 'a' }, 'host-chat', noThread)).toEqual({
    query: 'a',
  });
  expect(bindNoteThread('scverse', 'run_python', input, 'host-chat')).toBe(input);
  expect(bindNoteThread('scverse', 'run_python', input, null, cellInput)).toBe(input);
  expect(bindNoteThread('another', 'run_python', input, 'host-chat', cellInput)).toBe(input);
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
