import type { App } from '../app.js';
import type { MessageKind, TaskType } from '../domain/types.js';
import type { Conversation, Message, Task } from '../repositories/index.js';
import { truncate } from '../lib/util.js';

/** Which kind of work a message that expects a reply turns into. */
const KIND_TO_TYPE: Partial<Record<MessageKind, TaskType>> = {
  request_analysis: 'analysis',
  question: 'analysis',
  challenge: 'analysis',
  second_opinion: 'verification',
  review_request: 'code_review',
  error_report: 'analysis',
  message: 'general',
  user_request: 'general',
};

export interface PostInput {
  conversation: Conversation;
  task: Task | null;
  fromAgentId: string;
  toAgentId: string | null;
  kind: MessageKind;
  content: string;
  payload?: Record<string, unknown>;
  inReplyTo?: string | null;
  expectsReply?: boolean;
  isSimulated?: boolean;
}

export interface PostResult {
  message: Message | null;
  replyTask: Task | null;
  limited: string | null;
}

/**
 * Inter-agent communication (ADR-0006): every message is persisted; a message that expects a reply
 * becomes a reply task for the recipient. Limits prevent endless agent conversations.
 */
export class ConversationService {
  constructor(private readonly app: App) {}

  async conversationFor(task: Task): Promise<Conversation> {
    if (task.conversationId) {
      const c = await this.app.repos.conversations.get(task.conversationId);
      if (c) return c;
    }
    const settings = await this.app.settings();
    const c = await this.app.repos.conversations.create({ projectId: task.projectId, rootTaskId: task.rootId ?? task.id, topic: task.title, maxMessages: settings.limits.maxMessagesPerConversation });
    await this.app.repos.tasks.update(task.id, { conversationId: c.id });
    return c;
  }

  async post(input: PostInput): Promise<PostResult> {
    const settings = await this.app.settings();
    const conv = (await this.app.repos.conversations.get(input.conversation.id)) ?? input.conversation;
    const isSystemSender = input.fromAgentId === 'orchestrator' || input.fromAgentId === 'user';
    if (conv.status === 'closed' && !isSystemSender) return { message: null, replyTask: null, limited: `conversa encerrada (${conv.closedReason ?? 'sem motivo'})` };
    if (conv.messageCount >= conv.maxMessages && !isSystemSender) {
      await this.app.repos.conversations.close(conv.id, 'limite de mensagens atingido');
      await this.app.repos.conversations.addMessage({ conversationId: conv.id, fromAgentId: 'orchestrator', kind: 'system', content: `Limite de ${conv.maxMessages} mensagens atingido: conversa encerrada. Os agentes devem concluir com as informações disponíveis.` });
      this.app.bus.publish('conversation.closed', { conversationId: conv.id, reason: 'message_limit' });
      return { message: null, replyTask: null, limited: 'limite de mensagens da conversa atingido' };
    }
    if (conv.maxCostUsd !== null && conv.costUsd >= conv.maxCostUsd && !isSystemSender) {
      return { message: null, replyTask: null, limited: 'orçamento da conversa esgotado' };
    }

    const content = this.app.redactor.redactString(input.content).slice(0, 20_000);
    const recent = await this.app.repos.conversations.messages(conv.id, 1000);
    const lastFromSender = [...recent].reverse().find((m) => m.fromAgentId === input.fromAgentId);
    // A repeat is the same text to the same recipient answering the same message (answers to different questions are not repeats).
    if (lastFromSender && lastFromSender.content === content && lastFromSender.toAgentId === (input.toAgentId ?? null) && lastFromSender.inReplyTo === (input.inReplyTo ?? null)) {
      return { message: null, replyTask: null, limited: 'mensagem repetida ignorada' };
    }

    let expectsReply = !!input.expectsReply;
    let limited: string | null = null;
    let recipient = input.toAgentId ? await this.app.repos.agents.get(input.toAgentId) : null;
    if (expectsReply && (!recipient || !recipient.enabled)) {
      expectsReply = false;
      limited = `destinatário ${input.toAgentId ?? '—'} inválido ou desativado`;
      recipient = null;
    }
    if (expectsReply && input.toAgentId && !isSystemSender) {
      const exchanges = await this.app.repos.conversations.pairExchangeCount(conv.id, input.fromAgentId, input.toAgentId);
      if (exchanges >= settings.limits.maxPairExchanges) {
        expectsReply = false;
        limited = `limite de ${settings.limits.maxPairExchanges} idas e vindas entre ${input.fromAgentId} e ${input.toAgentId}`;
      }
    }
    const depth = (input.task?.depth ?? 0) + 1;
    if (expectsReply && depth > settings.limits.maxDelegationDepth + 1) {
      expectsReply = false;
      limited = 'profundidade máxima de delegação atingida';
    }

    const message = await this.app.repos.conversations.addMessage({
      conversationId: conv.id,
      taskId: input.task?.id ?? null,
      fromAgentId: input.fromAgentId,
      toAgentId: input.toAgentId,
      kind: input.kind,
      content,
      payload: { ...(input.payload ?? {}), ...(limited ? { limited } : {}) },
      inReplyTo: input.inReplyTo ?? null,
      expectsReply,
      isSimulated: input.isSimulated ?? false,
    });
    let replyTask: Task | null = null;
    if (expectsReply && recipient) {
      const type = KIND_TO_TYPE[input.kind] ?? 'general';
      replyTask = await this.app.repos.tasks.create({
        projectId: input.task?.projectId ?? conv.projectId,
        parentId: input.task?.id ?? null,
        rootId: input.task?.rootId ?? null,
        conversationId: conv.id,
        title: `Responder ${input.fromAgentId}: ${truncate(content.replace(/\s+/g, ' '), 80)}`,
        description: `${input.fromAgentId} enviou uma mensagem (${input.kind}) para você e aguarda resposta:\n\n${content}\n\nResponda de forma objetiva no campo "result". Se precisar de pesquisa, consulte antes a memória compartilhada.`,
        type,
        kind: 'reply',
        priority: input.task?.priority ?? 50,
        origin: input.fromAgentId === 'user' ? 'user' : 'agent',
        originAgentId: input.fromAgentId,
        originMessageId: message.id,
        preferredAgentId: recipient.id,
        depth,
        maxIterations: Math.min(4, settings.limits.maxIterationsPerTask),
      });
      await this.app.repos.conversations.setReplyTask(message.id, replyTask.id);
      this.app.bus.publish('task.created', { taskId: replyTask.id, status: replyTask.status, type: replyTask.type, kind: 'reply' });
      this.app.bus.publish('task.queued', { taskId: replyTask.id });
    }
    this.app.bus.publish('message.created', { conversationId: conv.id, messageId: message.id, from: message.fromAgentId, to: message.toAgentId, kind: message.kind });
    return { message, replyTask, limited };
  }
}
