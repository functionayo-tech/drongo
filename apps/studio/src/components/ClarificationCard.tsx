import React, { useEffect, useRef, useState } from 'react';
import type { ClarificationAnswer, ClarifyRunRequest, PendingClarification } from '@drongo/protocol';
import { MessageCircleQuestion, Square } from 'lucide-react';
import type { MessageKey } from '../i18n';
import { MarkdownContent } from './MarkdownContent';

interface ClarificationCardProps {
  pending: PendingClarification;
  busy: boolean;
  onClarify: (body: ClarifyRunRequest) => void;
  onStop: () => void;
  t: (key: MessageKey) => string;
}

export function ClarificationCard({ pending, busy, onClarify, onStop, t }: ClarificationCardProps) {
  const [index, setIndex] = useState(0);
  const [answers, setAnswers] = useState<ClarificationAnswer[]>(
    () => pending.questions.map(q => ({ questionId: q.id }))
  );
  const heading = useRef<HTMLHeadingElement>(null);
  const previousIndex = useRef(index);
  useEffect(() => {
    if (index !== previousIndex.current) heading.current?.focus();
    previousIndex.current = index;
  }, [index]);

  const question = pending.questions[index];
  const answer = answers[index];
  const count = pending.questions.length;
  const answered = Boolean(answer.optionId || answer.customText?.trim());
  const last = index === count - 1;
  const updateAnswer = (patch: Partial<ClarificationAnswer>) =>
    setAnswers(prev => prev.map((a, i) => i === index ? { ...a, ...patch } : a));
  const advance = () => {
    if (busy || !answered) return;
    if (last) {
      onClarify({
        clarificationId: pending.id,
        answers: answers.map(a => ({ ...a, customText: a.customText?.trim() || undefined })),
      });
    } else {
      setIndex(index + 1);
    }
  };

  return (
    <section
      className="clarification-card"
      aria-label={t('clarificationTitle')}
      data-testid="clarification-card"
    >
      <header className="clarification-heading">
        <MessageCircleQuestion size={16} />
        <strong>{t('clarificationTitle')}</strong>
        {count > 1 && <span className="badge mono">{index + 1} / {count}</span>}
      </header>
      {pending.summary && (
        <div className="clarification-summary">
          <MarkdownContent content={pending.summary} compact />
        </div>
      )}
      <div
        className="clarification-question"
        role="group"
        aria-labelledby="clarification-question"
        onKeyDown={e => {
          if (e.nativeEvent.isComposing || e.keyCode === 229 || busy) return;
          const target = e.target as HTMLElement | null;
          const isTyping = target?.tagName === 'INPUT' && (target as HTMLInputElement).type === 'text';
          if (!isTyping && /^[1-9]$/.test(e.key)) {
            const picked = question.options[Number(e.key) - 1];
            if (picked) {
              e.preventDefault();
              updateAnswer({ optionId: picked.id });
              return;
            }
          }
          if (e.key === 'Enter') {
            e.preventDefault();
            advance();
          }
        }}
      >
        {question.header && <span className="badge">{question.header}</span>}
        <h3 id="clarification-question" ref={heading} tabIndex={-1}>{question.question}</h3>
        {question.options.map((option, optIdx) => (
          <label key={option.id} className="clarification-option">
            <input
              type="radio"
              name={question.id}
              checked={answer.optionId === option.id}
              disabled={busy}
              onChange={() => updateAnswer({ optionId: option.id })}
            />
            <span className="clarification-keycap mono">{optIdx + 1}</span>
            <span className="clarification-option-body">
              <strong>{option.label}</strong>
              {option.description && <small>{option.description}</small>}
            </span>
            {option.recommended && <span className="badge pass">{t('recommended')}</span>}
          </label>
        ))}
        {question.allowCustom !== false && (
          <input
            type="text"
            className="input clarification-custom"
            value={answer.customText ?? ''}
            disabled={busy}
            aria-label={t('customAnswer')}
            placeholder={t('customAnswer')}
            onChange={e => updateAnswer({ customText: e.target.value })}
          />
        )}
      </div>
      {count > 1 && (
        <div className="clarification-steps" aria-hidden="true">
          {pending.questions.map((q, i) => <span key={q.id} className={i === index ? 'current' : ''} />)}
        </div>
      )}
      <footer className="clarification-actions">
        <button
          type="button"
          className="btn btn-ghost btn-xs"
          disabled={busy}
          onClick={() => onClarify({ clarificationId: pending.id, answers: [], skip: true })}
        >
          {t('skipClarification')}
        </button>
        <button type="button" className="btn btn-ghost btn-xs" onClick={onStop}>
          <Square size={12} />{t('stopRun')}
        </button>
        <div className="composer-actions">
          {index > 0 && (
            <button
              type="button"
              className="btn btn-xs"
              disabled={busy}
              onClick={() => setIndex(index - 1)}
            >
              {t('previousQuestion')}
            </button>
          )}
          <button
            type="button"
            className="btn btn-cta btn-xs"
            disabled={busy || !answered}
            onClick={advance}
          >
            {t(last ? 'confirmClarification' : 'nextQuestion')}
          </button>
        </div>
      </footer>
    </section>
  );
}
