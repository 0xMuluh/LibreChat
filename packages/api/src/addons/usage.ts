import { EModelEndpoint } from 'librechat-data-provider';
import { logger, runAsSystem, tenantStorage } from '@librechat/data-schemas';
import type { AllMethods, AppConfig } from '@librechat/data-schemas';
import type { GetAppConfigOptions } from '~/app/service';
import {
  prepareStructuredTokenSpend,
  bulkWriteTransactions,
  attachImpacts,
} from '~/agents/transactions';
import { getAppConfigOptionsFromUser, withSourceIdentity } from '~/app/service';
import { getBalanceConfig, getTransactionsConfig } from '~/app/config';
import { getGoogleTokenConfig } from '~/endpoints/google/pricing';

/** What usage is priced and written with. */
export interface UsageCore
  extends Pick<
    AllMethods,
    'getMultiplier' | 'getCacheMultiplier' | 'bulkInsertTransactions' | 'updateBalance'
  > {
  getAppConfig: (options?: GetAppConfigOptions) => Promise<AppConfig | undefined>;
  models: typeof import('mongoose').models;
}

/**
 * A model call the core did not make. An entry holds one call, because the long-context price
 * depends on the input of the call.
 */
export interface UsageEntry {
  userId: string;
  conversationId: string;
  model: string;
  /** `anthropic`, `openAI` or `google` */
  endpoint: string;
  /** Token counts. `input` leaves out the cache; `write1h` and `write12h` are parts of `write`. */
  usage: {
    input: number;
    write: number;
    write1h?: number;
    write12h?: number;
    read: number;
    output: number;
  };
  /**
   * What the call was for, such as `reports`. With `incomplete` the completion costs
   * `CANCEL_RATE` times as much.
   */
  context: string;
}

/** The endpoints whose calls can be priced here, from the name of the model. */
const PRICED_ENDPOINTS: string[] = [
  EModelEndpoint.anthropic,
  EModelEndpoint.openAI,
  EModelEndpoint.google,
];

/**
 * Writes the prompt and completion transactions of a model call the core did not make, at the
 * core's prices, and debits the user's balance. Rejects when it wrote no transaction. A debit
 * that fails is logged and does not reject, because the transactions are written by then.
 */
export async function recordUsage(
  core: UsageCore,
  { userId, conversationId, model, endpoint, usage, context }: UsageEntry,
): Promise<void> {
  if (!PRICED_ENDPOINTS.includes(endpoint)) {
    throw new Error(
      `Usage is recorded only for ${PRICED_ENDPOINTS.join(', ')}, not for the endpoint "${endpoint}"`,
    );
  }
  if ([userId, model].some((value) => typeof value !== 'string' || !value)) {
    throw new Error('Usage is recorded for a userId and a model, both non-empty strings');
  }
  const { input, write, write1h = 0, write12h = 0, read, output } = usage;
  const counts = [input, write, write1h, write12h, read, output];
  if (!counts.every((count) => Number.isSafeInteger(count) && count >= 0)) {
    throw new Error('Token counts must be whole numbers of at least 0');
  }
  const user = await runAsSystem(async () =>
    core.models.User.findById(userId)
      .select('role tenantId idOnTheSource')
      .lean<{ role?: string; tenantId?: string; idOnTheSource?: string } | null>(),
  );
  if (!user) {
    throw new Error(`There is no user ${userId}`);
  }

  /**
   * Runs in the user's tenant, with nothing else of the caller's context: an API key there would
   * be stamped on the transactions.
   */
  await tenantStorage.run({ tenantId: user.tenantId, userId }, async () => {
    const appConfig = await core.getAppConfig(
      getAppConfigOptionsFromUser({ ...withSourceIdentity(user), id: userId }),
    );
    const googleRates =
      endpoint === EModelEndpoint.google
        ? getGoogleTokenConfig(model, appConfig?.endpoints?.google?.tokenConfig)
        : undefined;
    const docs = prepareStructuredTokenSpend(
      {
        user: userId,
        conversationId,
        model,
        context,
        balance: getBalanceConfig(appConfig),
        transactions: getTransactionsConfig(appConfig),
        endpointTokenConfig: googleRates && { [model]: googleRates },
      },
      { promptTokens: { input, write, write1h, write12h, read }, completionTokens: output },
      core,
    );
    if (docs.length === 0) {
      throw new Error('Transactions are turned off, so the usage was not recorded');
    }
    attachImpacts(docs, { model, outputTokens: output });
    await bulkWriteTransactions(
      { user: userId, docs },
      {
        insertMany: core.bulkInsertTransactions,
        updateBalance: (debit) =>
          core.updateBalance(debit).catch((error) => {
            logger.error(
              `[addons] The usage of user ${userId} was recorded but not debited from the balance`,
              error,
            );
          }),
      },
    );
  });
}
