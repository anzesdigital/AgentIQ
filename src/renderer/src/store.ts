import { create } from 'zustand'
import type {
  AgentInfo,
  AppStatus,
  AutomationInfo,
  ChatMessage,
  InboxItem,
  JobInfo,
  LoopRequest,
  PermissionRequest,
  ThoughtEvent,
  UsageSnapshot
} from '@shared/types'

import type { TasksSnapshot } from '@shared/tasks'

const HISTORY_LIMIT = 50

/** A job result waiting in the input bar to go with the next message. */
export interface JobAttachment {
  id: string
  label: string
  /** Pill text, e.g. "✗ 3 de 120 tests fallan". */
  title: string
}

interface State {
  agents: AgentInfo[]
  thoughts: Record<string, ThoughtEvent>
  history: Record<string, ThoughtEvent[]>
  messages: ChatMessage[]
  streamText: string
  busy: boolean
  permissions: PermissionRequest[]
  selectedAgent?: string
  status?: AppStatus
  usage?: UsageSnapshot
  automations: AutomationInfo[]
  /** Hand-timed tasks. */
  tasks?: TasksSnapshot
  setTasks(tasks: TasksSnapshot): void
  /** Background jobs of the active conversation. */
  jobs: JobInfo[]
  jobAttachments: JobAttachment[]
  setJobs(jobs: JobInfo[]): void
  /** Adds or replaces a job (ignored if it belongs to another conversation). */
  upsertJob(job: JobInfo): void
  removeJob(id: string): void
  addJobAttachment(attachment: JobAttachment): void
  removeJobAttachment(id: string): void
  clearJobAttachments(): void
  /** «Pendiente de ti»: what loops could not finish. */
  inbox: InboxItem[]
  inboxOpen: boolean
  setInbox(items: InboxItem[]): void
  setInboxOpen(open: boolean): void
  /** Loops the brain wants to start, waiting for the user. */
  loopRequests: LoopRequest[]
  pushLoopRequest(req: LoopRequest): void
  dropLoopRequest(id: string): void
  /** Automations panel open; `automationFocus` is the one shown. */
  automationsOpen: boolean
  automationFocus?: string
  setAutomations(list: AutomationInfo[]): void
  openAutomations(id?: string): void
  closeAutomations(): void
  setUsage(usage: UsageSnapshot): void
  setAgents(agents: AgentInfo[]): void
  addThought(thought: ThoughtEvent): void
  setMessages(messages: ChatMessage[]): void
  addMessage(message: ChatMessage): void
  setStreamText(text: string): void
  setBusy(busy: boolean): void
  pushPermission(request: PermissionRequest): void
  shiftPermission(): void
  /** Removes a prompt the main process answered by itself. */
  dropPermission(id: string): void
  select(agentId?: string): void
  setStatus(status: AppStatus): void
  clearConversation(): void
  /** Shows a conversation opened from the history. */
  openConversation(messages: ChatMessage[]): void
}

export const useStore = create<State>((set) => ({
  agents: [],
  thoughts: {},
  history: {},
  messages: [],
  streamText: '',
  busy: false,
  permissions: [],
  automations: [],
  automationsOpen: false,
  inbox: [],
  inboxOpen: false,
  setInbox: (inbox) => set({ inbox }),
  setInboxOpen: (inboxOpen) => set({ inboxOpen }),
  loopRequests: [],
  pushLoopRequest: (req) => set((s) => ({ loopRequests: [...s.loopRequests.filter((r) => r.id !== req.id), req] })),
  dropLoopRequest: (id) => set((s) => ({ loopRequests: s.loopRequests.filter((r) => r.id !== id) })),
  setTasks: (tasks) => set({ tasks }),
  jobs: [],
  jobAttachments: [],
  setJobs: (jobs) => set({ jobs }),
  upsertJob: (job) =>
    set((s) => {
      if (s.status && job.conversationId !== s.status.conversation.id) return {}
      const exists = s.jobs.some((j) => j.id === job.id)
      return { jobs: exists ? s.jobs.map((j) => (j.id === job.id ? job : j)) : [...s.jobs, job] }
    }),
  removeJob: (id) => set((s) => ({ jobs: s.jobs.filter((j) => j.id !== id) })),
  addJobAttachment: (a) =>
    set((s) => ({ jobAttachments: [...s.jobAttachments.filter((x) => x.id !== a.id), a] })),
  removeJobAttachment: (id) => set((s) => ({ jobAttachments: s.jobAttachments.filter((x) => x.id !== id) })),
  clearJobAttachments: () => set({ jobAttachments: [] }),
  setAutomations: (automations) => set({ automations }),
  openAutomations: (automationFocus) => set((s) => ({ automationsOpen: true, automationFocus: automationFocus ?? s.automationFocus })),
  closeAutomations: () => set({ automationsOpen: false }),
  setAgents: (agents) => set({ agents }),
  addThought: (thought) =>
    set((s) => {
      const previous = s.history[thought.agentId] ?? []
      const history = thought.text
        ? { ...s.history, [thought.agentId]: [...previous, thought].slice(-HISTORY_LIMIT) }
        : s.history
      return { thoughts: { ...s.thoughts, [thought.agentId]: thought }, history }
    }),
  setMessages: (messages) => set({ messages }),
  addMessage: (message) =>
    set((s) => ({
      messages: [...s.messages, message],
      streamText: message.role === 'brain' ? '' : s.streamText
    })),
  setStreamText: (streamText) => set({ streamText }),
  setBusy: (busy) => set((s) => ({ busy, permissions: busy ? s.permissions : [] })),
  pushPermission: (request) => set((s) => ({ permissions: [...s.permissions, request] })),
  shiftPermission: () => set((s) => ({ permissions: s.permissions.slice(1) })),
  dropPermission: (id) => set((s) => ({ permissions: s.permissions.filter((p) => p.id !== id) })),
  select: (selectedAgent) => set({ selectedAgent }),
  setStatus: (status) => set({ status }),
  setUsage: (usage) => set({ usage }),
  clearConversation: () => set({ messages: [], streamText: '', thoughts: {}, history: {} }),
  openConversation: (messages) => set({ messages, streamText: '', thoughts: {}, history: {} })
}))
