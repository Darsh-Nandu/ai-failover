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

export function Code({ base, secret, model }: { base: string; secret: string | null; model: string }) {
  const [language, setLanguage] = useState<Language>('Python');
  const shown = SAMPLES[language](base, secret ? `${secret.slice(0, 9)}…` : 'YOUR_KEY', model);
  const full = SAMPLES[language](base, secret ?? 'YOUR_KEY', model).replace(/^\+/gm, '');
  return (
    <div className="code">
      <div className="code-bar">
        <div role="tablist" aria-label="Language">
          {(Object.keys(SAMPLES) as Language[]).map((l) => (
            <button type="button" role="tab" key={l} aria-selected={l === language} onClick={() => setLanguage(l)}>{l}</button>
          ))}
        </div>
        <CopyButton text={full} label="Copy" />
      </div>
      <pre tabIndex={0} aria-label={`${language} example`}><code>
        {shown.split('\n').map((line, i) => <span key={i} data-new={line.startsWith('+') || undefined}>{line.replace(/^\+/, '') || ' '}{'\n'}</span>)}
      </code></pre>
    </div>
  );
}
