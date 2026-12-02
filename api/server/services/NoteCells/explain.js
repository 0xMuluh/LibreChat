const {
  createExplainer,
  getBalanceConfig,
  getTransactionsConfig,
  createAnthropicCompletion,
} = require('@librechat/api');
const { spendTokens, findBalanceByUser } = require('~/models');
const models = require('./models');

let complete;

/** Explains a cell run for the request's user, paid from their balance. */
function explainExecution(req, input) {
  complete ??= createAnthropicCompletion(process.env.ANTHROPIC_API_KEY);
  return createExplainer({
    models,
    complete,
    billing: {
      balance: getBalanceConfig(req.config),
      transactions: getTransactionsConfig(req.config),
    },
    findBalance: findBalanceByUser,
    spendTokens,
  }).explainExecution(input);
}

module.exports = { explainExecution };
