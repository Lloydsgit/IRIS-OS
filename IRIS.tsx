// @ts-nocheck
import React, { useState, useEffect, useRef } from 'react';

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------
interface Message {
  role: 'user' | 'assistant';
  content: string;
}
type AvatarState = 'idle' | 'listening' | 'thinking' | 'speaking';

// ---------------------------------------------------------------------------
// Models
// ---------------------------------------------------------------------------
const MODELS: readonly string[] = [
  'llama-3.3-70b-versatile',
  'llama-3.1-8b-instant',
  'mixtral-8x7b-32768',
  'gemma-7b-it',
];
type ModelId = (typeof MODELS)[number];

const [selectedModel, setSelectedModel] = useState<ModelId>('llama-3.3-70b-versatile');
useEffect(() => {
  // persist model choice across sessions
  const saved = localStorage.getItem('iris_selected_model');
  if (saved) setSelectedModel(saved as ModelId);
}, []);

const SYSTEM_PROMPT = `You are IRIS, a highly capable AI assistant. You are truthful, never fabricate data, and if you don't know something you say so. You can use tools to retrieve real information from the internet (OSINT). Keep answers concise and useful.`;

// ---------------------------------------------------------------------------
// Main component
// ---------------------------------------------------------------------------
export default function IrisApp() {
  const [messages, setMessages] = useState<Message[]>([
    { role: 'assistant', content: 'Hello Lloyds. I am IRIS. How can I help you today?' },
  ]);
  const [input, setInput] = useState('');
  const [loading, setLoading] = useState(false);
  const [apiKey, setApiKey] = useState<string>('');
  const [showSettings, setShowSettings] = useState(false);
  const [avatarState, setAvatarState] = useState<AvatarState>('idle');
  const [listening, setListening] = useState(false);
  const [activeTab, setActiveTab] = useState<'chat' | 'tools'>('chat');
  const bottomRef = useRef<HTMLDivElement>(null);
  const recognitionRef = useRef<any>(null);
  const utteranceRef = useRef<SpeechSynthesisUtterance | null>(null);

  // Load API key from localStorage
  useEffect(() => {
    const saved = localStorage.getItem('iris_groq_key');
    if (saved) setApiKey(saved);
    else setShowSettings(true);
  }, []);

  // Auto-scroll chat
  useEffect(() => {
    bottomRef.current?.scrollIntoView({ behavior: 'smooth' });
  }, [messages]);

  // -----------------------------------------------------------------------
  // Speech‑to‑text (browser Web Speech API)
  // -----------------------------------------------------------------------
  const startListening = () => {
    const SpeechRecognition = (window as any).SpeechRecognition || (window as any).webkitSpeechRecognition;
    if (!SpeechRecognition) {
      alert('Speech recognition not supported in this browser.');
      return;
    }
    const recog = new SpeechRecognition();
    recog.lang = 'en-US';
    recog.interimResults = false;
    recog.maxAlternatives = 1;

    recog.onstart = () => {
      setListening(true);
      setAvatarState('listening');
    };
    recog.onresult = (event: any) => {
      const transcript = event.results[0][0].transcript;
      setInput(transcript);
      setListening(false);
      setAvatarState('idle');
      // auto-send after a short delay
      setTimeout(() => sendMessage(transcript), 200);
    };
    recog.onerror = () => {
      setListening(false);
      setAvatarState('idle');
    };
    recog.onend = () => {
      setListening(false);
      setAvatarState('idle');
    };
    recog.start();
    recognitionRef.current = recog;
  };

  // -----------------------------------------------------------------------
  // Text‑to‑speech (browser SpeechSynthesis)
  // -----------------------------------------------------------------------
  const speak = (text: string) => {
    if (!window.speechSynthesis) return;
    window.speechSynthesis.cancel();
    const utter = new SpeechSynthesisUtterance(text);
    utter.lang = 'en-GB';
    utter.rate = 1.05;
    utter.pitch = 0.95;
    utter.volume = 1;
    const voices = window.speechSynthesis.getVoices();
    const preferred = voices.find((v) => v.name.toLowerCase().includes('daniel') || v.name.toLowerCase().includes('google uk english male'));
    if (preferred) utter.voice = preferred;
    utter.onstart = () => setAvatarState('speaking');
    utter.onend = () => setAvatarState('idle');
    utteranceRef.current = utter;
    window.speechSynthesis.speak(utter);
  };

  // -----------------------------------------------------------------------
  // Send message to Groq
  // -----------------------------------------------------------------------
  const sendMessage = async (overrideText?: string) => {
    const text = (overrideText ?? input).trim();
    if (!text || loading) return;

    if (!apiKey) {
      setShowSettings(true);
      return;
    }

    const userMsg: Message = { role: 'user', content: text };
    const updated = [...messages, userMsg];
    setMessages(updated);
    setInput('');
    setLoading(true);
    setAvatarState('thinking');

    try {
      const res = await fetch('https://api.groq.com/openai/v1/chat/completions', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${apiKey}`,
        },
        body: JSON.stringify({
          model: selectedModel,
          messages: [
            { role: 'system', content: SYSTEM_PROMPT },
            ...updated.map((m) => ({ role: m.role, content: m.content })),
          ],
          temperature: 0.4,
          max_tokens: 2048,
        }),
      });

      if (!res.ok) {
        const err = await res.text();
        throw new Error(`Groq API error (${res.status}): ${err}`);
      }

      const data = await res.json();
      const reply = data.choices?.[0]?.message?.content ?? 'No response from assistant.';
      const assistantMsg: Message = { role: 'assistant', content: reply };
      setMessages((prev) => [...prev, assistantMsg]);
      speak(reply);
    } catch (err: any) {
      setMessages((prev) => [
        ...prev,
        { role: 'assistant', content: `⚠️ Error: ${err.message}` },
      ]);
      setAvatarState('idle');
    } finally {
      setLoading(false);
    }
  };

  // -----------------------------------------------------------------------
  // UI
  // -----------------------------------------------------------------------
  return (
    <div className="min-h-screen bg-gradient-to-br from-slate-900 via-slate-950 to-black text-white flex flex-col font-sans">
      {/* Header */}
      <header className="flex items-center justify-between px-6 py-3 border-b border-white/10 backdrop-blur-sm bg-black/30 sticky top-0 z-20">
        <div className="flex items-center gap-3">
          <AvatarMini state={avatarState} />
          <div>
            <h1 className="text-lg font-semibold tracking-wide">IRIS</h1>
            <p className="text-xs text-white/50">Cloud‑Native Human AI</p>
          </div>
        </div>
        <div className="flex items-center gap-2">
          <button
            onClick={() => setActiveTab('chat')}
            className={`px-3 py-1.5 rounded-lg text-sm transition ${activeTab === 'chat' ? 'bg-white/20' : 'hover:bg-white/10'}`}
          >
            Chat
          </button>
          <button
            onClick={() => setActiveTab('tools')}
            className={`px-3 py-1.5 rounded-lg text-sm transition ${activeTab === 'tools' ? 'bg-white/20' : 'hover:bg-white/10'}`}
          >
            OSINT Tools
          </button>
          <button
            onClick={() => setShowSettings(true)}
            className="px-3 py-1.5 rounded-lg text-sm bg-white/10 hover:bg-white/20 transition"
          >
            ⚙️ Settings
          </button>
        </div>
      </header>

      {/* Main content */}
      <main className="flex-1 flex flex-col overflow-hidden">
        {activeTab === 'chat' ? (
          <ChatView
            messages={messages}
            input={input}
            setInput={setInput}
            sendMessage={sendMessage}
            loading={loading}
            listening={listening}
            startListening={startListening}
            avatarState={avatarState}
            bottomRef={bottomRef}
            selectedModel={selectedModel}
            setSelectedModel={setSelectedModel}
          />
        ) : (
          <ToolsView apiKey={apiKey} />
        )}
      </main>

      {/* Settings modal */}
      {showSettings && (
        <div className="fixed inset-0 bg-black/70 backdrop-blur-sm flex items-center justify-center z-50 p-4">
          <div className="bg-slate-900 border border-white/15 rounded-2xl max-w-md w-full p-6 shadow-2xl">
            <h2 className="text-xl font-semibold mb-4">Settings</h2>
            <label className="block text-sm text-white/70 mb-1">Groq API Key</label>
            <input
              type="password"
              value={apiKey}
              onChange={(e) => setApiKey(e.target.value)}
              placeholder="gsk_..."
              className="w-full bg-black/40 border border-white/20 rounded-lg px-3 py-2 text-white outline-none focus:border-cyan-400 mb-4"
            />
            <p className="text-xs text-white/40 mb-4">
              Stored locally in your browser. Never sent anywhere except Groq.
            </p>
            {/* Model selector */}
            <label className="block text-sm text-white/70 mb-1">Model</label>
            <select
              value={selectedModel}
              onChange={(e) => {
                const newModel: ModelId = e.target.value as ModelId;
                setSelectedModel(newModel);
                localStorage.setItem('iris_selected_model', newModel);
              }}
              className="w-full bg-black/40 border border-white/20 rounded-lg px-3 py-2 text-white outline-none focus:border-cyan-400 mb-4"
            >
              {MODELS.map((m) => (
                <option key={m} value={m}>
                  {m}
                </option>
              ))}
            </select>
            <div className="flex justify-end gap-2">
              <button
                onClick={() => setShowSettings(false)}
                className="px-4 py-2 rounded-lg text-sm bg-white/10 hover:bg-white/20"
              >
                Cancel
              </button>
              <button
                onClick={() => {
                  localStorage.setItem('iris_groq_key', apiKey);
                  setShowSettings(false);
                }}
                className="px-4 py-2 rounded-lg text-sm bg-cyan-600 hover:bg-cyan-500 font-medium"
              >
                Save
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}

// ---------------------------------------------------------------------------
// Chat View
// ---------------------------------------------------------------------------
function ChatView({
  messages,
  input,
  setInput,
  sendMessage,
  loading,
  listening,
  startListening,
  avatarState,
  bottomRef,
  selectedModel,
  setSelectedModel,
}: any) {
  return (
    <div className="flex-1 flex flex-col overflow-hidden">
      <div className="flex-1 overflow-y-auto px-4 py-6 space-y-4 max-w-3xl w-full mx-auto">
        {messages.map((m: Message, i: number) => (
          <div key={i} className={`flex ${m.role === 'user' ? 'justify-end' : 'justify-start'}`}>
            <div
              className={`max-w-[80%] rounded-2xl px-4 py-2.5 text-sm leading-relaxed ${m.role === 'user' ? 'bg-cyan-600/80 text-white rounded-br-md' : 'bg-white/10 text-white/90 rounded-bl-md border border-white/10'}`}
            >
              {m.content}
            </div>
          </div>
        ))}

        {loading && (
          <div className="flex justify-start">
            <div className="bg-white/10 border border-white/10 rounded-2xl rounded-bl-md px-4 py-2.5 text-sm text-white/60 animate-pulse">
              IRIS is thinking…
            </div>
          </div>
        )}

        <div ref={bottomRef} />
      </div>

      {/* Input bar */}
      <div className="border-t border-white/10 bg-black/40 backdrop-blur-md px-4 py-4">
        <div className="max-w-3xl mx-auto flex items-center gap-2">
          <button
            onClick={startListening}
            className={`w-11 h-11 rounded-full flex items-center justify-center transition ${listening ? 'bg-red-500 animate-pulse' : 'bg-white/10 hover:bg-white/20'}`}
            title="Speak"
          >
            <span className="text-lg">🎤</span>
          </button>
          <input
            value={input}
            onChange={(e) => setInput(e.target.value)}
            onKeyDown={(e) => e.key === 'Enter' && sendMessage()}
            placeholder="Ask IRIS anything…"
            className="flex-1 bg-white/5 border border-white/15 rounded-xl px-4 py-3 text-white placeholder-white/30 outline-none focus:border-cyan-400 transition"
          />
          <button
            onClick={() => sendMessage()}
            disabled={loading || !input.trim()}
            className="px-5 py-3 rounded-xl bg-cyan-600 hover:bg-cyan-500 disabled:opacity-40 disabled:cursor-not-allowed font-medium transition"
          >
            Send
          </button>
        </div>
      </div>

      {/* Big avatar overlay */}
      <AvatarFull state={avatarState} />
    </div>
  );
}

// ---------------------------------------------------------------------------
// OSINT Tools View
// ---------------------------------------------------------------------------
function ToolsView({ apiKey }: { apiKey: string }) {
  const [tool, setTool] = useState<'crt' | 'wayback' | 'ip' | 'dns'>('crt');
  const [query, setQuery] = useState('');
  const [result, setResult] = useState<string>('');
  const [loading, setLoading] = useState(false);

  const runTool = async () => {
    if (!query.trim()) return;
    setLoading(true);
    setResult('');
    try {
      let out = '';
      if (tool === 'crt') {
        const res = await fetch(`https://crt.sh/?q=%25.${encodeURIComponent(query)}&output=json`);
        const data = await res.json();
        out = JSON.stringify(data.slice(0, 20), null, 2);
      } else if (tool === 'wayback') {
        const res = await fetch(
          `https://web.archive.org/cdx/search/cdx?url=${encodeURIComponent(query)}&output=json&limit=10&fl=timestamp,original,statuscode`
        );
        const data = await res.json();
        out = JSON.stringify(data, null, 2);
      } else if (tool === 'ip') {
        const res = await fetch(`https://ipapi.co/${encodeURIComponent(query)}/json/`);
        const data = await res.json();
        out = JSON.stringify(data, null, 2);
      } else if (tool === 'dns') {
        const res = await fetch(`https://dns.google/resolve?name=${encodeURIComponent(query)}&type=A`);
        const data = await res.json();
        out = JSON.stringify(data, null, 2);
      }
      setResult(out);
    } catch (err: any) {
      setResult(`Error: ${err.message}`);
    } finally {
      setLoading(false);
    }
  };

  return (
    <div className="flex-1 overflow-y-auto px-4 py-6">
      <div className="max-w-3xl mx-auto space-y-6">
        <div className="bg-white/5 border border-white/10 rounded-2xl p-5">
          <h2 className="text-xl font-semibold mb-1">OSINT Tools</h2>
          <p className="text-sm text-white/50 mb-4">Real queries against free public APIs.</p>

          <div className="flex flex-wrap gap-2 mb-4">
            {[['crt', 'Certificate Transparency'], ['wayback', 'Wayback Machine'], ['ip', 'IP Geolocation'], ['dns', 'DNS Lookup']] as const}.map(
              ([id, label]) => (
                <button
                  key={id}
                  onClick={() => setTool(id as any)}
                  className={`px-3 py-1.5 rounded-lg text-sm transition ${tool === id ? 'bg-cyan-600/80' : 'bg-white/10 hover:bg-white/20'}`}
                >
                  {label}
                </button>
              )
            )
          </div>

          <div className="flex gap-2">
            <input
              value={query}
              onChange={(e) => setQuery(e.target.value)}
              onKeyDown={(e) => e.key === 'Enter' && runTool()}
              placeholder={tool === 'ip' ? '8.8.8.8' : 'example.com'}
              className="flex-1 bg-black/40 border border-white/20 rounded-xl px-4 py-2.5 text-white outline-none focus:border-cyan-400"
            />
            <button
              onClick={runTool}
              disabled={loading}
              className="px-5 py-2.5 rounded-xl bg-cyan-600 hover:bg-cyan-500 disabled:opacity-40 font-medium"
            >
              {loading ? 'Running…' : 'Run'}
            </button>
          </div>
        </div>

        {result && (
          <div className="bg-black/60 border border-white/10 rounded-2xl p-4 overflow-x-auto">
            <pre className="text-xs text-cyan-200 whitespace-pre-wrap break-all">{result}</pre>
          </div>
        )}
      </div>
    </div>
  );
}

// ---------------------------------------------------------------------------
// Avatar components
// ---------------------------------------------------------------------------
function AvatarMini({ state }: { state: AvatarState }) {
  return (
    <div className="relative w-10 h-10 rounded-full bg-gradient-to-br from-cyan-500/30 to-blue-500/30 border border-white/20 flex items-center justify-center overflow-hidden">
      <div className="flex gap-1.5">
        <span
          className={`w-1.5 h-1.5 rounded-full bg-white transition ${state === 'listening' ? 'animate-pulse' : ''}`}
        />
        <span
          className={`w-1.5 h-1.5 rounded-full bg-white transition ${state === 'listening' ? 'animate-pulse' : ''}`}
        />
      </div>
    </div>
  );
}

function AvatarFull({ state }: { state: AvatarState }) {
  return (
    <div className="pointer-events-none fixed bottom-24 right-6 opacity-80">
      <div className="relative w-24 h-24 rounded-full bg-gradient-to-br from-cyan-500/20 to-blue-500/20 border border-white/20 flex items-center justify-center backdrop-blur-md">
        {/* Eyes */}
        <div className="flex gap-4 -mt-3">
          <span
            className={`w-2.5 h-2.5 rounded-full bg-white ${state === 'listening' ? 'animate-pulse' : ''}`}
          />
          <span
            className={`w-2.5 h-2.5 rounded-full bg-white ${state === 'listening' ? 'animate-pulse' : ''}`}
          />
        </div>
        {/* Mouth */}
        <div
          className="absolute bottom-6 w-8 h-1.5 rounded-full bg-white/70 transition-all ${state === 'speaking' ? 'h-3 w-6 animate-pulse' : ''}"
        />
      </div>
    </div>
  );
}
