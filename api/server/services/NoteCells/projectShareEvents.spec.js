const mockEmit = jest.fn();
const mockLean = jest.fn();
const mockFindOne = jest.fn(() => ({ select: () => ({ lean: mockLean }) }));

jest.mock('@librechat/api', () => ({ emitNoteEvent: (...args) => mockEmit(...args) }));
jest.mock('@librechat/data-schemas', () => ({ logger: { warn: jest.fn() } }));
jest.mock('mongoose', () => ({
  models: { SharedLink: { findOne: (...args) => mockFindOne(...args) } },
}));

const { withShareEvents } = require('./projectShareEvents');

const shareProjectChat = jest.fn();
const stopProjectChat = jest.fn();
const chats = withShareEvents({ shareProjectChat, stopProjectChat });
const input = { projectId: 'project-1', conversationId: 'note-1', author: 'author-1' };
const event = {
  conversationId: 'note-1',
  userId: 'author-1',
  shareId: 'chat-1',
  projectId: 'project-1',
};

beforeEach(() => {
  jest.clearAllMocks();
  mockLean.mockResolvedValue({ conversationId: 'note-1', author: 'author-1' });
});

test('sharing a note with a project tells the add-ons', async () => {
  const result = { ok: true, value: { chatId: 'chat-1' } };
  shareProjectChat.mockResolvedValue(result);
  await expect(chats.shareProjectChat(input)).resolves.toBe(result);
  expect(mockEmit).toHaveBeenCalledWith('note.share.created', event);
});

test('a refused sharing tells nothing', async () => {
  shareProjectChat.mockResolvedValue({ ok: false, error: { code: 'not_found' } });
  await chats.shareProjectChat(input);
  expect(mockEmit).not.toHaveBeenCalled();
});

test('stopping names the author, also when the owner of the project stops it', async () => {
  stopProjectChat.mockResolvedValue(true);
  await expect(chats.stopProjectChat('project-1', 'chat-1')).resolves.toBe(true);
  expect(stopProjectChat).toHaveBeenCalledWith('project-1', 'chat-1', undefined);
  expect(mockEmit).toHaveBeenCalledWith('note.share.removed', event);
});

test('nothing stopped tells nothing, and a failed read does not hold the stop', async () => {
  stopProjectChat.mockResolvedValueOnce(false).mockResolvedValueOnce(true);
  await expect(chats.stopProjectChat('project-1', 'chat-1', 'other')).resolves.toBe(false);
  mockLean.mockRejectedValueOnce(new Error('not read'));
  await expect(chats.stopProjectChat('project-1', 'chat-1', 'author-1')).resolves.toBe(true);
  expect(mockEmit).not.toHaveBeenCalled();
});
