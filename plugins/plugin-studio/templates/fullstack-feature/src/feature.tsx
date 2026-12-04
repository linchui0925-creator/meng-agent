import { useEffect, useState, type FormEvent } from 'react'
import { type SidebarFeatureViewProps, defineSidebarFeature } from '@meng/ui'

interface EchoResult {
  ok?: boolean
  text?: string
  error?: string
}

interface ItemsResult {
  ok?: boolean
  items?: string[]
  error?: string
}

function StarterView({ invoke }: SidebarFeatureViewProps) {
  const [text, setText] = useState('')
  const [result, setResult] = useState('')
  const [items, setItems] = useState<string[]>([])
  const [error, setError] = useState('')

  async function load() {
    try {
      const reply = await invoke<ItemsResult>('{{id}}.list')
      setItems(reply.items ?? [])
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : String(reason))
    }
  }

  useEffect(() => {
    void load()
  }, [])

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    setError('')
    try {
      const reply = await invoke<EchoResult>('{{id}}.echo', { text })
      setResult(reply.text ?? '')
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : String(reason))
    }
  }

  // 写后端并把返回的新状态直接落进界面, 不再额外回读一次。
  async function save() {
    setError('')
    try {
      const reply = await invoke<ItemsResult>('{{id}}.add', { text })
      setItems(reply.items ?? [])
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : String(reason))
    }
  }

  return (
    <section className="feature-starter" aria-label={{slotLabelJson}}>
      <form className="feature-starter__form" onSubmit={submit}>
        <input
          aria-label="text"
          value={text}
          onChange={(event) => setText(event.currentTarget.value)}
          placeholder={{slotLabelJson}}
        />
        <button type="submit">发送</button>
        <button type="button" onClick={save}>保存</button>
      </form>
      <output className="feature-starter__result" aria-live="polite">{error || result}</output>
      <ul className="feature-starter__items">
        {items.map((item, index) => <li key={`${index}-${item}`}>{item}</li>)}
      </ul>
    </section>
  )
}

export default defineSidebarFeature({
  title: {{slotLabelJson}},
  icon: (
    <svg viewBox="0 0 16 16" aria-hidden="true">
      <path d="M3 3.5h10v7H7l-3 2.5v-2.5H3z" />
    </svg>
  ),
  view: StarterView,
})
