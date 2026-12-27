import { useEffect, useId, useRef } from 'react';
import { useSetAtom } from 'jotai';
import { Button, Input, Label, Spinner, Textarea, fieldControl } from '@librechat/client';
import type { ReviewCommentContent, ReviewCommentType } from '~/data-provider/Notes/reviewsApi';
import type { TranslationKeys } from '~/hooks';
import type { Draft } from './state';
import { setDraftAtom, useDraft } from './state';
import { TYPE_LABELS, safeLink } from './text';
import { failureText } from './failure';
import { useLocalize } from '~/hooks';

const FILE_TYPES: ReviewCommentType[] = ['fix', 'mia', 'bioc', 'check', 'gap'];
/** What a comment without lines can be. */
const WHOLE_TYPES: ReviewCommentType[] = ['check', 'gap'];

/** The longest texts the server takes. */
const TITLE_CHARS = 200;
const WHY_CHARS = 4000;
const CODE_CHARS = 20000;
const LINK_CHARS = 2000;

/** What is wrong with a draft, or null. `lines`: how many the file has; null without a file. */
function problemOf(draft: Draft, lines: number | null): TranslationKeys | null {
  if (!draft.title.trim() || !draft.why.trim()) {
    return 'com_ui_note_review_needs_text';
  }
  if (lines != null) {
    const [from, to] = [Number(draft.fromLine), Number(draft.toLine)];
    if (!Number.isInteger(from) || !Number.isInteger(to) || from < 1 || to < from || to > lines) {
      return 'com_ui_note_review_needs_lines';
    }
  }
  return draft.link.trim() && !safeLink(draft.link.trim()) ? 'com_ui_note_review_needs_link' : null;
}

function contentOf(draft: Draft, lines: number | null): ReviewCommentContent {
  return {
    type: draft.type,
    title: draft.title.trim(),
    why: draft.why.trim(),
    fromLine: lines == null ? null : Number(draft.fromLine),
    toLine: lines == null ? null : Number(draft.toLine),
    replacement: lines != null && draft.replacement.trim() ? draft.replacement : null,
    link: draft.link.trim() || null,
    linkTitle: draft.linkTitle.trim() || null,
  };
}

/** The fields of a comment, new or being changed. The draft lives in `draftsAtom`. */
export default function Form({
  id,
  lines,
  onSave,
  onClose,
}: {
  /** The key of the draft. */
  id: string;
  lines: number | null;
  /** Resolves once saved; the draft stays when it fails. */
  onSave: (content: ReviewCommentContent) => Promise<unknown>;
  /** The form is done with, saved or given up. */
  onClose: () => void;
}) {
  const localize = useLocalize();
  const fieldId = useId();
  const draft = useDraft(id);
  const setDraft = useSetAtom(setDraftAtom);
  const title = useRef<HTMLInputElement>(null);

  useEffect(() => {
    if (draft?.focus) {
      title.current?.focus();
      setDraft(id, { ...draft, focus: false });
    }
  }, [id, draft, setDraft]);

  if (!draft) {
    return null;
  }

  const { saving: isSaving = false, problem } = draft;
  const set = (change: Partial<Draft>) => setDraft(id, { ...draft, ...change, touched: true });
  const close = () => {
    onClose();
    setDraft(id, null);
  };
  const save = async () => {
    if (isSaving) {
      return;
    }
    const found = problemOf(draft, lines);
    if (found) {
      setDraft(id, { ...draft, problem: localize(found) });
      return;
    }
    setDraft(id, { ...draft, saving: true, problem: undefined });
    try {
      await onSave(contentOf(draft, lines));
      close();
    } catch (error) {
      setDraft(id, { ...draft, problem: failureText(error, localize) });
    }
  };
  const field = (name: 'link' | 'linkTitle' | 'fromLine' | 'toLine', label: TranslationKeys) => (
    <div className="min-w-0 flex-1 space-y-1">
      <Label htmlFor={`${fieldId}-${name}`}>{localize(label)}</Label>
      <Input
        id={`${fieldId}-${name}`}
        value={draft[name]}
        readOnly={isSaving}
        maxLength={name === 'link' ? LINK_CHARS : TITLE_CHARS}
        inputMode={name === 'link' || name === 'linkTitle' ? undefined : 'numeric'}
        onChange={(event) => set({ [name]: event.target.value })}
      />
    </div>
  );

  return (
    <form
      noValidate
      aria-label={localize('com_ui_note_review_form')}
      className="border-border-medium bg-surface-primary text-text-primary space-y-3 rounded-lg border p-3 text-sm"
      onSubmit={(event) => {
        event.preventDefault();
        void save();
      }}
      onKeyDown={(event) => {
        // Escape would close the panel. It closes the form instead, if nothing was typed.
        if (event.key === 'Escape') {
          event.preventDefault();
          if (!draft.touched) {
            close();
          }
        }
      }}
    >
      <div className="flex flex-wrap gap-3">
        <div className="min-w-40 flex-1 space-y-1">
          <Label htmlFor={`${fieldId}-type`}>{localize('com_ui_note_review_field_type')}</Label>
          <select
            id={`${fieldId}-type`}
            value={draft.type}
            disabled={isSaving}
            onChange={(event) => set({ type: event.target.value as ReviewCommentType })}
            className={fieldControl}
          >
            {(lines == null ? WHOLE_TYPES : FILE_TYPES).map((type) => (
              <option key={type} value={type}>
                {localize(TYPE_LABELS[type])}
              </option>
            ))}
          </select>
        </div>
        {lines != null && (
          <div className="flex min-w-40 flex-1 gap-3">
            {field('fromLine', 'com_ui_note_review_field_from')}
            {field('toLine', 'com_ui_note_review_field_to')}
          </div>
        )}
      </div>
      <div className="space-y-1">
        <Label htmlFor={`${fieldId}-title`}>{localize('com_ui_note_review_field_title')}</Label>
        <Input
          ref={title}
          id={`${fieldId}-title`}
          value={draft.title}
          readOnly={isSaving}
          maxLength={TITLE_CHARS}
          onChange={(event) => set({ title: event.target.value })}
        />
      </div>
      <div className="space-y-1">
        <Label htmlFor={`${fieldId}-why`}>{localize('com_ui_note_review_field_why')}</Label>
        <Textarea
          id={`${fieldId}-why`}
          value={draft.why}
          readOnly={isSaving}
          maxLength={WHY_CHARS}
          onChange={(event) => set({ why: event.target.value })}
          className="resize-y"
        />
      </div>
      {lines != null && (
        <div className="space-y-1">
          <Label htmlFor={`${fieldId}-code`}>{localize('com_ui_note_review_field_code')}</Label>
          <Textarea
            variant="code"
            spellCheck={false}
            id={`${fieldId}-code`}
            value={draft.replacement}
            readOnly={isSaving}
            maxLength={CODE_CHARS}
            onChange={(event) => set({ replacement: event.target.value })}
            className="resize-y"
          />
        </div>
      )}
      <div className="flex flex-wrap gap-3">
        {field('link', 'com_ui_note_review_field_link')}
        {field('linkTitle', 'com_ui_note_review_field_link_title')}
      </div>
      {problem && (
        <p role="alert" className="text-text-destructive text-xs">
          {problem}
        </p>
      )}
      <div className="flex justify-end gap-2">
        <Button type="button" size="sm" variant="outline" onClick={close} disabled={isSaving}>
          {localize('com_ui_cancel')}
        </Button>
        <Button type="submit" size="sm" variant="submit" disabled={isSaving}>
          {isSaving && <Spinner className="size-4" aria-hidden="true" />}
          {localize('com_ui_save')}
        </Button>
      </div>
    </form>
  );
}
