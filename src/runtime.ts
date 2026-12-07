import type { Config } from "./config.js";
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
    } else {
      log(`WARNING: expert provider "${config.experts.provider}" is not available in v0. Only "stub" exists.`);
    }
  }

  const telemetry = config.telemetry.enabled ? new LocalTelemetry() : new NoopTelemetry();
  const router = new Router({ config, store, channels, providers, telemetry, log });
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
