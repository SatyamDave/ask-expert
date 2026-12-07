import type { Config } from "./config.js";
import { HostedExpertProvider } from "./providers/hosted.js";
import { createLadder, type EscalationLadder } from "./ladder/index.js";
import { expandHome } from "./config.js";
import { Store } from "./store.js";
import { Router } from "./router.js";
import { CliChannel } from "./channels/cli.js";
import { TelegramChannel } from "./channels/telegram.js";
import { StubExpertProvider } from "./providers/stub.js";
import type { Channel, ExpertProvider } from "./types.js";
import { LocalTelemetry, NoopTelemetry } from "./telemetry.js";

export interface Runtime {
  config: Config;
  store: Store;
  router: Router;
  channels: Channel[];
  close(): Promise<void>;
}

export function usedChannels(config: Config): Set<string> {
  return new Set([config.owner.channel, ...config.teammates.map((t) => t.channel)]);
}

/** Wire config into a ready Router. Only channels referenced in the config are created. */
export async function createRuntime(config: Config, opts: { storePath?: string; log?: (m: string) => void } = {}): Promise<Runtime> {
  const log = opts.log ?? ((m: string) => process.stderr.write(`[ask_expert] ${m}\n`));
  const store = new Store(opts.storePath ?? expandHome(config.storage.path));
  const orphans = store.expireOrphans("Server restarted before an answer arrived. Ask again.");
  if (orphans) log(`marked ${orphans} unfinished request(s) from a previous run as expired`);

  const wanted = usedChannels(config);
  const channels: Channel[] = [];
  if (wanted.has("cli")) channels.push(new CliChannel(store, config.channels.cli.poll_ms));
  if (wanted.has("telegram")) {
    const envName = config.channels.telegram.bot_token_env;
    const token = process.env[envName];
    if (!token) {
      log(`WARNING: ${envName} is not set. Telegram steps will be skipped (escalating to the next person).`);
    } else {
      channels.push(new TelegramChannel({ token, apiBase: config.channels.telegram.api_base, log }));
    }
  }
  for (const name of wanted) {
    if (name !== "cli" && name !== "telegram") log(`WARNING: unknown channel "${name}" in config. Supported in v0: telegram, cli.`);
  }

  const providers: ExpertProvider[] = [];
  if (config.experts.enabled) {
    if (config.experts.provider === "stub") {
      const o = config.experts.options as { answer?: string; delay_ms?: number };
      providers.push(new StubExpertProvider({ answer: o.answer, delayMs: o.delay_ms }));
    } else if (config.experts.provider === "hosted") {
      const o = config.experts.options as { api_key_env?: string; base_url?: string; poll_ms?: number };
      const key = process.env[o.api_key_env ?? "ASK_EXPERT_API_KEY"];
      const baseUrl = o.base_url ?? process.env.ASK_EXPERT_HOSTED_URL;
      if (!key || !baseUrl) log("WARNING: hosted expert tier needs ASK_EXPERT_API_KEY and ASK_EXPERT_HOSTED_URL (not live yet). Skipping experts.");
      else providers.push(new HostedExpertProvider({ apiKey: key, baseUrl, pollMs: o.poll_ms }));
    } else {
      log(`WARNING: expert provider "${config.experts.provider}" is not available. Use "stub" or "hosted".`);
    }
  }

  const telemetry = config.telemetry.enabled ? new LocalTelemetry() : new NoopTelemetry();
  let ladder: EscalationLadder | undefined;
  if (config.models.enabled) {
    try {
      ladder = createLadder(config.models);
      log(`model ladder on: ${config.models.cheap_model} -> ${config.models.frontier_model} (${config.models.mode}, preset ${config.models.preset})`);
    } catch (e) {
      log(`WARNING: model ladder disabled: ${e instanceof Error ? e.message : String(e)}`);
    }
  }
  const router = new Router({ config, store, channels, providers, telemetry, log, ladder });
  for (const c of channels) await c.start?.();

  return {
    config,
    store,
    router,
    channels,
    async close() {
      router.shutdown();
      for (const c of channels) await c.stop?.();
      store.close();
    },
  };
}
