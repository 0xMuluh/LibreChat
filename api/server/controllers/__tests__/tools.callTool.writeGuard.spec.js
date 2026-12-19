const mockInvoke = jest.fn();
const mockCreateToolCall = jest.fn(() => Promise.resolve());
const mockRefuseConversationWrite = jest.fn();

jest.mock('@librechat/data-schemas', () => ({
  logger: { debug: jest.fn(), error: jest.fn(), warn: jest.fn() },
}));

jest.mock('@librechat/api', () => ({
  ...jest.requireActual('@librechat/api'),
  checkAccess: jest.fn(async () => true),
  refuseConversationWrite: mockRefuseConversationWrite,
}));

jest.mock('~/models', () => ({
  createToolCall: mockCreateToolCall,
  getRoleByName: jest.fn(),
  getToolCallsByConvo: jest.fn(),
  getMessage: jest.fn(async () => ({ messageId: 'message-id', conversationId: 'signed-note' })),
}));

jest.mock('~/server/services/Files/process', () => ({
  processFileURL: jest.fn(),
  uploadImageBuffer: jest.fn(),
}));
jest.mock('~/server/services/Files/retention', () => ({
  getRetentionExpiry: jest.fn(async () => ({})),
}));
jest.mock('~/server/services/Files/Code/process', () => ({
  processCodeOutput: jest.fn(),
  runPreviewFinalize: jest.fn(),
}));
jest.mock('~/server/services/Tools/credentials', () => ({ loadAuthValues: jest.fn() }));
jest.mock('~/app/clients/tools/util', () => ({
  loadTools: jest.fn(async () => ({ loadedTools: [{ invoke: mockInvoke }] })),
}));

const { callTool } = require('../tools');

function createRequest() {
  return {
    params: { toolId: 'execute_code' },
    body: { code: 'print(1)', messageId: 'message-id', conversationId: 'forged' },
    config: { fileStrategy: 'local', imageOutputType: 'png', webSearch: {} },
    user: { id: 'user-id' },
  };
}

function createResponse() {
  return { status: jest.fn().mockReturnThis(), json: jest.fn().mockReturnThis() };
}

describe('callTool write guard', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    mockInvoke.mockResolvedValue({ content: 'output' });
  });

  it("asks the guard about the message's conversation and runs nothing when it refuses", async () => {
    mockRefuseConversationWrite.mockImplementationOnce(async (_req, res) => {
      res.status(423).json({ error: 'The note is signed off' });
      return true;
    });
    const req = createRequest();
    const res = createResponse();

    await callTool(req, res);

    expect(mockRefuseConversationWrite).toHaveBeenCalledWith(req, res, 'signed-note', 'tool.call');
    expect(res.status).toHaveBeenCalledWith(423);
    expect(mockInvoke).not.toHaveBeenCalled();
    expect(mockCreateToolCall).not.toHaveBeenCalled();
  });

  it('runs the tool and saves its output when the guard allows it', async () => {
    mockRefuseConversationWrite.mockResolvedValueOnce(false);
    const res = createResponse();

    await callTool(createRequest(), res);

    expect(mockInvoke).toHaveBeenCalledTimes(1);
    expect(mockCreateToolCall).toHaveBeenCalledWith(
      expect.objectContaining({ conversationId: 'signed-note' }),
    );
    expect(res.status).toHaveBeenCalledWith(200);
  });
});
