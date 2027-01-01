import { useEffect, useRef, useState } from "react";
import { Box, Text, useApp, useInput, usePaste } from "ink";
import { configured, keyFor, type Profile } from "../providers/profiles.js";
import * as discovery from "../providers/discovery.js";
import { plain } from "../terminal.js";
import { lilac, orange } from "./views.js";

const names = { groq: "Groq", openai: "OpenAI", openrouter: "OpenRouter", ollama: "Ollama" };
const order = ["groq", "openai", "openrouter", "ollama"] as const;
type Live = typeof order[number];
type Page = "provider" | "key" | "busy" | "models" | "manual" | "start" | "install" | "pull" | "confirm" | "retry";
type Props = {
  profiles: Profile[];
  initial?: Profile;
  onConnect(profile: Profile): void;
  onCancel?: () => void;
  onIssues?: () => void;
  onServer(stop: () => void): void;
  services?: typeof discovery;
};

export function ProviderSetup({ profiles, initial, onConnect, onCancel, onIssues, onServer, services = discovery }: Props) {
  const { exit } = useApp();
  const [provider, setProvider] = useState<Live>("groq");
  const [page, setPage] = useState<Page>("provider");
  const [index, setIndex] = useState(0);
  const [models, setModels] = useState<string[]>([]);
  const [query, setQuery] = useState("");
  const [message, setMessage] = useState("");
  const [binary, setBinary] = useState("");
  const [download, setDownload] = useState("");
  const [hasInput, setHasInput] = useState(false);
  // Keep secrets out of terminal output, prompt history and React state.
  const secret = useRef("");
  const request = useRef<AbortController | null>(null);
  const profile = (id: Live) => profiles.find(item => item.provider === id)!;
  const local = provider === "ollama";
  const name = names[provider];

  function show(next: Page, note = "") {
    setIndex(0);
    setQuery("");
    setMessage(note);
    setPage(next);
    if (next === "provider" || next === "key") {
      secret.current = "";
      setHasInput(false);
    }
  }

  async function work(label: string, action: (signal: AbortSignal) => Promise<void>, failure: () => void) {
    request.current?.abort();
    const controller = new AbortController();
    request.current = controller;
    show("busy", label);
    try { await action(controller.signal); }
    catch { if (!controller.signal.aborted) failure(); }
    finally { if (request.current === controller) request.current = null; }
  }

  function list(id: Live, items: string[], preferred = profile(id).model) {
    if (preferred && items.includes(preferred)) items = [preferred, ...items.filter(m => m !== preferred)];
    setModels(items);
    if (!items.length) {
      if (id === "ollama") show("pull", "No local models installed.");
      else show("manual", "No chat models listed. Enter a model ID.");
    } else show("models");
  }

  function loadCloud(id: discovery.Cloud, key: string) {
    secret.current = key;
    void work("Loading " + names[id] + " models…", async signal => {
      const { status, models } = await services.cloudModels(id, key, signal);
      signal.throwIfAborted();
      if (status === 401) show("key", "Key rejected. Enter another key.");
      else if (status === 403) show("manual", "Model listing denied. Enter an ID or change your key.");
      else if (status === 429) show("retry", "Rate limit reached. Retry later.");
      else if (status !== 200) show("retry", "Provider returned HTTP " + status + ".");
      else list(id, models);
    }, () => show("retry", "Could not reach " + names[id] + ". Check your connection."));
  }

  function choose(id: Live) {
    setProvider(id);
    if (id !== "ollama") {
      const item = profile(id);
      const key = item.missing.includes(id.toUpperCase() + "_API_KEY") ? undefined : keyFor(item);
      if (key) loadCloud(id, key);
      else show("key");
      return;
    }
    void work("Checking Ollama on 127.0.0.1:11434…", async signal => {
      try {
        const items = await services.installedModels(signal);
        signal.throwIfAborted();
        list("ollama", items);
      } catch {
        signal.throwIfAborted();
        const file = await services.findOllama();
        signal.throwIfAborted();
        if (file) { setBinary(file); show("start"); }
        else show("install");
      }
    }, () => show("retry", "Could not detect Ollama."));
  }

  useEffect(() => {
    if (initial && initial.provider !== "replay") choose(initial.provider);
    return () => { request.current?.abort(); secret.current = ""; };
  }, []);

  function start() {
    void work("Starting Ollama…", async signal => {
      const server = await services.startOllama(binary, signal);
      if (signal.aborted) return server.stop();
      onServer(server.stop);
      list("ollama", server.models);
    }, () => show("retry", "Could not start Ollama. Start it manually and retry."));
  }

  function pull() {
    void work("Downloading " + download + "…", async signal => {
      await services.pullModel(download, signal, status => {
        if (!signal.aborted) setMessage(download + "  " + status);
      });
      const items = await services.installedModels(signal);
      signal.throwIfAborted();
      list("ollama", items, items.includes(download) ? download : download + ":latest");
    }, () => show("pull", "Download failed. Check the model tag, disk space and connection."));
  }

  function back() {
    request.current?.abort();
    if (page === "provider") return onCancel ? onCancel() : setIndex(0);
    if (page === "confirm") return show("pull");
    if ((page === "pull" || page === "manual") && models.length) return show("models");
    setModels([]);
    show("provider");
  }

  const filtered = models.filter(model => model.toLowerCase().includes(query.toLowerCase()));
  const suggestions = [profile("ollama").model, "qwen3:4b", "qwen2.5:7b"]
    .filter((id, i, all) => discovery.isLocalModel(id) && !models.includes(id) && all.indexOf(id) === i);
  const options: string[] = page === "provider" ? order.map(id => {
    const ready = !profile(id).missing.includes(id.toUpperCase() + "_API_KEY");
    return names[id].padEnd(14) + (id === "ollama" ? "Local models" : ready ? "Key available" : "API key");
  }) : page === "models" ? [...filtered, local ? "+ Download another model" : "+ Enter a model ID"]
    : page === "pull" && !query ? suggestions
    : page === "install" ? ["Check again", "Open official download page"]
    : page === "start" ? ["Back to providers", "Start Ollama for this session", "Check again"]
    : page === "confirm" ? ["Cancel", "Download " + download]
    : page === "retry" ? local ? ["Check again"] : ["Retry", "Enter a different key", "Enter a model ID"]
    : [];
  const first = Math.max(0, Math.min(index - 3, options.length - 7));

  function enter() {
    if (page === "provider") return choose(order[index]!);
    if (page === "key" && provider !== "ollama") {
      const key = secret.current.trim();
      if (!key || /\s/.test(key)) return show("key", "Enter a single API key.");
      return loadCloud(provider, key);
    }
    if (page === "models") {
      const model = filtered[index];
      if (model) return onConnect(configured(provider, model, secret.current));
      return show(local ? "pull" : "manual");
    }
    if (page === "pull" || page === "manual") {
      const model = (query || options[index] || "").trim();
      if (!(local ? discovery.isLocalModel(model) : discovery.modelId.test(model))) {
        return setMessage("Enter a valid " + (local ? "local model tag." : "model ID."));
      }
      if (!local) return onConnect(configured(provider, model, secret.current));
      setDownload(model);
      return show("confirm");
    }
    if (page === "start") return index === 0 ? back() : index === 1 ? start() : choose("ollama");
    if (page === "confirm") return index === 1 ? pull() : back();
    if (page === "install") {
      if (!index) return choose("ollama");
      return void work("Opening the installer page…", async signal => {
        await services.openInstaller();
        signal.throwIfAborted();
        show("retry", "Finish installing Ollama in your browser, then check again.");
      }, () => show("retry", "Install Ollama from " + discovery.installer + " and retry."));
    }
    if (page === "retry") {
      if (provider === "ollama") return choose(provider);
      if (index === 1) return show("key");
      if (index === 2) return show("manual");
      return loadCloud(provider, secret.current);
    }
  }

  function type(text: string, erase = false) {
    if (page === "key") {
      secret.current = erase ? secret.current.slice(0, -1) : (secret.current + text).slice(0, 4096);
      setHasInput(!!secret.current);
      setMessage("");
    } else if (["manual", "models", "pull"].includes(page)) {
      setQuery(old => erase ? old.slice(0, -1) : (old + plain(text).replace(/[\r\n\t]/g, "")).slice(0, 200));
      setIndex(0);
    }
  }

  usePaste(text => type(text.trim()));
  useInput((input, key) => {
    if (page === "provider" && onIssues && input.toLowerCase() === "i") return onIssues();
    if (key.ctrl && input === "c") { request.current?.abort(); return exit(); }
    if (key.escape) return back();
    if (page === "busy") return;
    if (key.ctrl && input === "k" && !local && page !== "provider") return show("key");
    if (key.return) return enter();
    if (options.length && (key.upArrow || key.downArrow)) {
      return setIndex(i => (i + (key.downArrow ? 1 : -1) + options.length) % options.length);
    }
    if (key.backspace || key.delete) return type("", true);
    if (!key.ctrl && !key.meta && input) type(input);
  });

  return (
    <Box flexDirection="column" marginY={1}>
      <Text bold color={orange}>Coding Agent  /  {page === "provider" ? "Choose a provider" : name}</Text>
      {page === "provider" && <Text dimColor>{onCancel ? "Connecting starts a fresh conversation." : "Choose where to run your coding session."}</Text>}
      {page === "provider" && onIssues && <Text color={lilac}>I  GitHub Issues · explore or replay without a key</Text>}
      {message && <Text color={page === "busy" ? lilac : "yellow"}>{plain(message)}</Text>}
      {page === "key" && <>
        <Text>{name} API key  {hasInput ? "••••••••" : "›"}</Text>
        <Text dimColor>Hidden and kept in memory until exit. Enter loads models from {name}.</Text>
      </>}
      {page === "models" && <>
        <Text>{local ? "Installed models" : "Choose a chat model with tool support"}  ·  {filtered.length}</Text>
        <Text dimColor>Filter  › {query}</Text>
      </>}
      {page === "manual" && <Text>Model ID  › {query}</Text>}
      {page === "pull" && <>
        <Text>Which model should Ollama download?</Text>
        <Text dimColor>Select a suggestion or type a tag. Browse https://ollama.com/library</Text>
        <Text>Model  › {query}</Text>
      </>}
      {page === "confirm" && <Text>Allow Ollama to download {download}? This may use several GB of data and disk space.</Text>}
      {page === "install" && <Text>Ollama was not found. Install from {discovery.installer} and check again.</Text>}
      {page === "start" && <>
        <Text>Ollama is installed but unreachable. Start a local server?</Text>
        <Text dimColor>{plain(binary)} serve  ·  127.0.0.1:11434</Text>
      </>}
      {options.slice(first, first + 7).map((option, offset) => (
        <Text key={first + offset} color={first + offset === index ? lilac : undefined}>
          {first + offset === index ? "› " : "  "}{option}
        </Text>
      ))}
      <Text dimColor>{options.length ? "↑↓ select  ·  " : ""}{page !== "busy" ? "Enter confirm  ·  " : ""}
        {!local && ["models","manual","retry"].includes(page) ? "Ctrl+K change key  ·  " : ""}
        {page === "provider" && !onCancel ? "Ctrl+C quit" : page === "busy" ? "Esc cancel" : "Esc back"}</Text>
    </Box>
  );
}
