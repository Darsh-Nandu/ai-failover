import { useState } from 'react';
import { CopyButton } from './hooks.tsx';

type Language = 'Python' | 'JavaScript' | 'curl';
/** A line that starts with + is one that changes. */
const SAMPLES: Record<Language, (base: string, key: string, model: string) => string> = {
  Python: (base, key, model) => `from openai import OpenAI

client = OpenAI(
+    base_url="${base}",
+    api_key="${key}",
)

reply = client.chat.completions.create(
    model="${model}",
    messages=[{"role": "user", "content": "Hello"}],
)
print(reply.choices[0].message.content)`,
  JavaScript: (base, key, model) => `import OpenAI from 'openai';

const client = new OpenAI({
+  baseURL: '${base}',
+  apiKey: '${key}',
});

const reply = await client.chat.completions.create({
  model: '${model}',
  messages: [{ role: 'user', content: 'Hello' }],
});
console.log(reply.choices[0].message.content);`,
  curl: (base, key, model) => `curl -i ${base}/chat/completions \\
+  -H "Authorization: Bearer ${key}" \\
  -H "Content-Type: application/json" \\
  -d '{
    "model": "${model}",
    "messages": [{"role": "user", "content": "Hello"}]
  }'`,
};

/** Examples behind tabs. `full` is what gets copied, if that is not what is shown. */
export function Samples({ samples, label }: { samples: Record<string, { shown: string; full?: string }>; label: string }) {
  const names = Object.keys(samples);
  const [chosen, setChosen] = useState(names[0]!);
  const { shown, full = shown } = samples[chosen]!;
  return (
    <div className="code">
      <div className="code-bar">
        <div role="tablist" aria-label={label}>
          {names.map((name) => (
            <button type="button" role="tab" key={name} aria-selected={name === chosen} onClick={() => setChosen(name)}>{name}</button>
          ))}
        </div>
        <CopyButton text={full.replace(/^\+/gm, '')} label="Copy" />
      </div>
      <pre tabIndex={0} aria-label={`${chosen} example`}><code>
        {shown.split('\n').map((line, i) => <span key={i} data-new={line.startsWith('+') || undefined}>{line.replace(/^\+/, '') || ' '}{'\n'}</span>)}
      </code></pre>
    </div>
  );
}

/** How an app uses the gateway. The key is shortened on the screen, but not in the copy. */
export function Code({ base, secret, model }: { base: string; secret: string | null; model: string }) {
  const samples = Object.entries(SAMPLES).map(([name, write]) => [name, {
    shown: write(base, secret ? `${secret.slice(0, 9)}…` : 'YOUR_KEY', model), full: write(base, secret ?? 'YOUR_KEY', model),
  }]);
  return <Samples label="Language" samples={Object.fromEntries(samples)} />;
}
