import { cellRefsFilter, collectCellRefs } from './shareScope';

const cellA = '6560a1b2c3d4e5f6a7b8c9d0';
const cellB = '6560a1b2c3d4e5f6a7b8c9d1';
const cellC = '6560a1b2c3d4e5f6a7b8c9d2';

test('collects cell ids from tool output, arguments and text, and tool call keys', () => {
  const refs = collectCellRefs([
    { text: `see <!-- noteCell cellId=${cellC} executionId=e1 status=completed -->` },
    {
      content: [
        { type: 'text', text: { value: 'no cell here' } },
        {
          type: 'tool_call',
          tool_call: {
            id: 'call_1',
            args: '{"code":"x"}',
            output: `<!-- noteCell cellId=${cellA} executionId=e2 status=completed -->\n[cell_id: "${cellA}"]`,
          },
        },
        { type: 'tool_call', tool_call: { id: 'call_2', args: { cell_id: cellB, code: 'y' } } },
        { type: 'tool_call', tool_call: { id: 'call_3', output: '[cell_id: "not-an-id"]' } },
      ],
    },
  ]);

  expect(refs.cellIds.sort()).toEqual([cellA, cellB, cellC].sort());
  expect(refs.blockKeys).toEqual(['tool-call_1', 'tool-call_2', 'tool-call_3']);
});

test('collects the cells a subagent ran, also one that another subagent started', () => {
  const call = (id: string, more = {}) => ({ type: 'tool_call', tool_call: { id, ...more } });
  const inner = call('call_3', { output: `[cell_id: "${cellB}"]` });
  const refs = collectCellRefs([
    {
      content: [
        call('call_1', {
          subagent_content: [
            { type: 'text', text: 'Running it.' },
            call('call_2', { output: `<!-- noteCell cellId=${cellA} executionId=e -->` }),
            call('call_4', { subagent_content: [inner] }),
          ],
        }),
      ],
    },
  ]);

  expect(refs.cellIds.sort()).toEqual([cellA, cellB].sort());
  expect(refs.blockKeys.sort()).toEqual([
    'tool-call_1',
    'tool-call_2',
    'tool-call_3',
    'tool-call_4',
  ]);
});

test('collects a code review from the first line of a tool output only', () => {
  const marker = (id: string) => `<!-- noteReview reviewId=${id} added=1 refused=0 -->`;
  const call = (output: string, more = {}) => ({
    type: 'tool_call',
    tool_call: { id: 'c', output, ...more },
  });
  const { reviewIds } = collectCellRefs([
    { text: marker(cellC), content: [{ type: 'text', text: marker(cellC) }] },
    {
      content: [
        // The code a review shows can hold such a line itself.
        call(`${marker(cellA)}\n1| ${marker(cellC)}`),
        call(`1| x\n${marker(cellC)}`),
        call('', { subagent_content: [call(marker(cellB))] }),
      ],
    },
  ]);
  expect(reviewIds).toEqual([cellA, cellB]);
});

test('a query for no references is null, so nothing is matched', () => {
  expect(cellRefsFilter(collectCellRefs([{ text: 'plain' }]))).toBeNull();
  expect(cellRefsFilter({ cellIds: [cellA], blockKeys: [] })).toEqual({
    $or: [{ _id: { $in: [cellA] } }],
  });
  expect(cellRefsFilter({ cellIds: [], blockKeys: [], messageIds: ['m1'] })).toEqual({
    $or: [{ messageId: { $in: ['m1'] } }],
  });
});
