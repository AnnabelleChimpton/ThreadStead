import React, { useState, useRef, useCallback, useEffect } from "react";
import { useRouter } from "next/router";
import { markdownToSafeHtmlWithEmojis } from "@/lib/comment-markup";
import { markdownToSafeHtml } from "@/lib/utils/sanitization/html";
import Preview from "@/components/ui/forms/PreviewForm";
import { validatePostTitle } from "@/lib/domain/validation";
import EmojiPicker from "@/components/ui/feedback/EmojiPicker";
import SmartUrlShortener from "@/components/ui/forms/SmartUrlShortener";
import Link from "next/link";
import { getCsrfToken } from '@/lib/api/client/csrf-fetch';
import { requestCapability } from '@/lib/api/client/capability';
import imageCompression from 'browser-image-compression';
import { uploadsAsIs } from '@/lib/media/media-types';
import { PixelIcon } from '@/components/ui/PixelIcon';
import { VISIBILITY_LABELS, VISIBILITY_HINTS } from "@/components/core/content/VisibilityBadge";
import LoadingSpinner from "@/components/ui/feedback/LoadingSpinner";

type Visibility = "public" | "followers" | "friends" | "private";
type PostIntent = "sharing" | "asking" | "feeling" | "announcing" | "showing" | "teaching" | "looking" | "celebrating" | "recommending";

type ThreadRingMembership = {
  id: string;
  name: string;
  slug: string;
  role: string;
  visibility: string;
};

interface PostEditorProps {
  draftOwnerId?: string | null;
  mode?: "create" | "edit";
  initialData?: {
    id?: string;
    title?: string;
    content?: string;
    visibility?: Visibility;
    intent?: PostIntent | null;
    isSpoiler?: boolean;
    contentWarning?: string;
    selectedRings?: string[];
    metadata?: {
      mood?: string;
      listeningTo?: string;
      reading?: string;
      drinking?: string;
      location?: string;
    };
  };
  onSubmit?: (data: any) => Promise<void>;
  onCancel?: () => void;
  submitLabel?: string;
  intentStampsEnabled?: boolean;
  postTitlesRequired?: boolean;
  respondingToPrompt?: {
    id: string;
    title: string;
    threadRingSlug: string;
  } | null;
}

const VIS_OPTS: Visibility[] = ["public", "followers", "friends", "private"];

const INTENT_OPTS: { v: PostIntent; label: string; description: string }[] = [
  { v: "sharing", label: "sharing", description: "Share something interesting" },
  { v: "asking", label: "asking", description: "Ask for help or advice" },
  { v: "feeling", label: "feeling", description: "Express emotions or mood" },
  { v: "announcing", label: "announcing", description: "Make an announcement" },
  { v: "showing", label: "showing", description: "Show off something cool" },
  { v: "teaching", label: "teaching", description: "Teach or explain something" },
  { v: "looking", label: "looking for", description: "Looking for something" },
  { v: "celebrating", label: "celebrating", description: "Celebrate achievements" },
  { v: "recommending", label: "recommending", description: "Recommend something great" },
];

const TOOLBAR_ITEMS = [
  { label: "Bold", icon: <span className="font-bold">B</span>, action: "bold", markdown: "**" },
  { label: "Italic", icon: <span className="italic">I</span>, action: "italic", markdown: "*" },
  { label: "Heading 1", icon: "H1", action: "h1", markdown: "# " },
  { label: "Heading 2", icon: "H2", action: "h2", markdown: "## " },
  { label: "Heading 3", icon: "H3", action: "h3", markdown: "### " },
  { label: "Quote", icon: <PixelIcon name="article" size={16} />, action: "quote", markdown: "> " },
  { label: "Code", icon: <PixelIcon name="code" size={16} />, action: "code", markdown: "`" },
  { label: "Code Block", icon: <PixelIcon name="code" size={16} />, action: "codeblock", markdown: "```" },
  { label: "Link", icon: <PixelIcon name="link" size={16} />, action: "link", markdown: "[text](url)" },
  { label: "Image", icon: <PixelIcon name="image" size={16} />, action: "image", markdown: "![alt](url)" },
  { label: "Bullet List", icon: <PixelIcon name="more-horizontal" size={16} />, action: "ul", markdown: "- " },
  { label: "Numbered List", icon: "1.", action: "ol", markdown: "1. " },
  { label: "Task List", icon: <PixelIcon name="check" size={16} />, action: "tasklist", markdown: "- [ ] " },
  { label: "Table", icon: <PixelIcon name="chart" size={16} />, action: "table", markdown: "| Header 1 | Header 2 |\n|----------|----------|\n| Cell 1   | Cell 2   |" },
  { label: "Footnote", icon: "¹", action: "footnote", markdown: "[^1]" },
  { label: "Horizontal Rule", icon: <PixelIcon name="minus" size={16} />, action: "hr", markdown: "---" },
];

export default function PostEditor({
  mode = "create",
  draftOwnerId,
  initialData,
  onSubmit,
  onCancel,
  submitLabel,
  intentStampsEnabled = true,
  postTitlesRequired = true,
  respondingToPrompt,
}: PostEditorProps) {
  const router = useRouter();
  const textareaRef = useRef<HTMLTextAreaElement>(null);
  const fileInputRef = useRef<HTMLInputElement>(null);

  const [title, setTitle] = useState(initialData?.title || "");
  const [content, setContent] = useState(initialData?.content || "");
  const [visibility, setVisibility] = useState<Visibility>(initialData?.visibility || "public");
  // New posts start on the most general intent, so it never blocks publishing
  const [intent, setIntent] = useState<PostIntent | null>(
    initialData?.intent || (mode === "create" ? "sharing" : null)
  );
  const [activeTab, setActiveTab] = useState<"write" | "preview">("write");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [titleError, setTitleError] = useState<string | null>(null);
  // Field errors show only after the first submit attempt, then update live
  const [submitAttempted, setSubmitAttempted] = useState(false);
  const [uploadingImage, setUploadingImage] = useState(false);
  const [uploadProgress, setUploadProgress] = useState(0);
  const [isDragging, setIsDragging] = useState(false);
  const [isSpoiler, setIsSpoiler] = useState(initialData?.isSpoiler || false);
  const [contentWarning, setContentWarning] = useState(initialData?.contentWarning || "");
  const [draftSaved, setDraftSaved] = useState(false);
  const [isMetadataOpen, setIsMetadataOpen] = useState(false);

  const [threadRings, setThreadRings] = useState<ThreadRingMembership[]>([]);
  const [chosenRings, setSelectedRings] = useState<string[]>(initialData?.selectedRings || []);
  const selectedRings = respondingToPrompt ? [respondingToPrompt.threadRingSlug] : chosenRings;
  // "Only me" and a ring pull in opposite directions; say so where both choices are made
  const privateWithRing = mode === "create" && visibility === "private" && selectedRings.length > 0;
  const [ringsLoading, setRingsLoading] = useState(false);
  const [ringsError, setRingsError] = useState(false);

  // Journal Metadata State
  const [mood, setMood] = useState(initialData?.metadata?.mood || "");
  const [listeningTo, setListeningTo] = useState(initialData?.metadata?.listeningTo || "");
  const [reading, setReading] = useState(initialData?.metadata?.reading || "");
  const [drinking, setDrinking] = useState(initialData?.metadata?.drinking || "");
  const [location, setLocation] = useState(initialData?.metadata?.location || "");

  const [previewHtml, setPreviewHtml] = useState("<p class='opacity-60'>(Nothing to preview)</p>");

  // The page remounts this editor when the resident or destination changes.
  const scope = respondingToPrompt ? ["prompt", respondingToPrompt.threadRingSlug, respondingToPrompt.id]
    : ["post", ...(initialData?.selectedRings ?? [])];
  const draftKey = mode === "create" && draftOwnerId !== null
    ? "threadstead_post_draft:v2:" + JSON.stringify([draftOwnerId, ...scope]) : null;
  const savedTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const published = useRef(false);
  const attempt = useRef<{ id: string; snapshot: string } | null>(null);
  const [storageError, setStorageError] = useState(false);

  useEffect(() => {
    if (!draftKey) return;
    try {
      const raw = localStorage.getItem(draftKey);
      if (!raw) return;
      const { publishId, ...draft } = JSON.parse(raw);
      if (typeof draft.title !== "string" || typeof draft.content !== "string") return;
      setTitle(draft.title);
      setContent(draft.content);
      setVisibility(VIS_OPTS.includes(draft.visibility) ? draft.visibility : "private");
      if (INTENT_OPTS.some(option => option.v === draft.intent)) setIntent(draft.intent);
      if (Array.isArray(draft.rings) && draft.rings.every((r: unknown) => typeof r === "string")) setSelectedRings(draft.rings);
      setIsSpoiler(draft.isSpoiler === true);
      const text = (value: unknown) => typeof value === "string" ? value : "";
      setContentWarning(text(draft.contentWarning));
      setMood(text(draft.mood));
      setReading(text(draft.reading));
      setListeningTo(text(draft.listeningTo));
      setDrinking(text(draft.drinking));
      setLocation(text(draft.location));
      if (typeof publishId === "string") attempt.current = { id: publishId, snapshot: JSON.stringify(draft) };
    } catch { setStorageError(true); }
  }, [draftKey]);

  const snapshot = JSON.stringify({ title, content, intent, visibility, rings: chosenRings,
    isSpoiler, contentWarning, mood, reading, drinking, listeningTo, location });
  const saveDraft = useCallback(() => {
    if (!draftKey || published.current) return;
    try {
      const draft = JSON.parse(snapshot);
      if (!draft.title && !draft.content) {
        localStorage.removeItem(draftKey);
        return;
      }
      const publishId = attempt.current?.snapshot === snapshot ? attempt.current.id : undefined;
      localStorage.setItem(draftKey, JSON.stringify({ ...draft, publishId }));
      setStorageError(false);
      setDraftSaved(true);
      if (savedTimer.current) clearTimeout(savedTimer.current);
      savedTimer.current = setTimeout(() => setDraftSaved(false), 2000);
    } catch { setStorageError(true); }
  }, [draftKey, snapshot]);

  useEffect(() => {
    if (!draftKey) return;
    const timeout = setTimeout(saveDraft, 1000);
    return () => {
      clearTimeout(timeout);
      if (savedTimer.current) clearTimeout(savedTimer.current);
    };
  }, [draftKey, saveDraft]);

  const clearDraft = () => {
    if (!draftKey) return;
    published.current = true;
    try { localStorage.removeItem(draftKey); } catch { setStorageError(true); }
  };

  // Warn on unload
  useEffect(() => {
    const handleBeforeUnload = (e: BeforeUnloadEvent) => {
      if ((title || content) && !busy) {
        e.preventDefault();
        e.returnValue = "";
      }
    };
    window.addEventListener("beforeunload", handleBeforeUnload);
    return () => window.removeEventListener("beforeunload", handleBeforeUnload);
  }, [title, content, busy]);

  // Comprehensive client-side title validation
  const validateTitle = (titleText: string) => {
    if (!titleText && postTitlesRequired) {
      return "Post title is required";
    }

    if (titleText) {
      const validation = validatePostTitle(titleText);
      if (!validation.ok) {
        return validation.message;
      }
    }

    return null;
  };

  // Re-validate the title as it changes, once the user has tried to submit
  useEffect(() => {
    if (submitAttempted) setTitleError(validateTitle(title));
  }, [title, postTitlesRequired, submitAttempted]);

  // Update preview when content changes
  useEffect(() => {
    let cancelled = false;

    async function updatePreview() {
      if (!content.trim()) {
        setPreviewHtml("<p class='opacity-60'>(Nothing to preview)</p>");
        return;
      }

      try {
        const html = await markdownToSafeHtmlWithEmojis(content);
        if (!cancelled) {
          setPreviewHtml(html);
        }
      } catch (error) {
        console.error('Failed to process preview:', error);
        if (!cancelled) {
          setPreviewHtml(markdownToSafeHtml(content));
        }
      }
    }

    updatePreview();

    return () => {
      cancelled = true;
    };
  }, [content]);

  useEffect(() => {
    fetchThreadRingMemberships();
  }, []);

  const fetchThreadRingMemberships = async () => {
    setRingsLoading(true);
    setRingsError(false);
    try {
      const response = await fetch("/api/threadrings/my-memberships");
      if (!response.ok) throw new Error(`HTTP ${response.status}`);
      const { rings } = await response.json();
      setThreadRings(Array.isArray(rings) ? rings : []);
    } catch (error) {
      console.error("Failed to fetch ThreadRing memberships:", error);
      setRingsError(true);
    } finally {
      setRingsLoading(false);
    }
  };

  const isValidImageFile = (file: File): boolean => {
    // Check MIME type first
    if (file.type.startsWith('image/')) {
      return true;
    }

    // For files with missing/incorrect MIME types (common with HEIC on mobile),
    // check file extension as fallback
    const fileName = file.name.toLowerCase();
    const validExtensions = ['.jpg', '.jpeg', '.png', '.gif', '.webp', '.heic', '.heif'];
    return validExtensions.some(ext => fileName.endsWith(ext));
  };

  const handleImageUpload = async (file: File) => {
    if (!file) return;

    if (!isValidImageFile(file)) {
      setError('Please select an image file (JPEG, PNG, GIF, WebP, or HEIC)');
      return;
    }

    if (file.size > 25 * 1024 * 1024) {
      setError('Image must be less than 25MB');
      return;
    }

    setUploadingImage(true);
    setUploadProgress(0);
    setError(null);

    // GIF, PNG and WebP go up as they are: the server keeps their animation,
    // transparency and exact pixels and makes the smaller sizes itself (25MB
    // cap, checked above and again on the server). Only photos (JPEG, HEIC)
    // are compressed here; that's also what turns HEIC into something
    // browsers can show.
    let fileToUpload = file;

    if (!uploadsAsIs(file)) {
      try {
        setUploadProgress(10); // Show progress during compression
        const options = {
          maxSizeMB: 3,          // Target 3MB max
          maxWidthOrHeight: 2400, // High quality for displays
          useWebWorker: true,     // Don't block UI
          fileType: 'image/jpeg'  // Convert to JPEG (handles HEIC conversion)
        };

        fileToUpload = await imageCompression(file, options);
        setUploadProgress(20);
      } catch (compressionError: any) {
        setError(`Failed to compress image: ${compressionError?.message || 'Unknown error'}. Try a smaller photo or different format.`);
        setUploadingImage(false);
        setUploadProgress(0);
        return;
      }
    }

    try {
      const token = await requestCapability('media');

      const formData = new FormData();
      formData.append('file', fileToUpload);
      formData.append('cap', token);
      formData.append('context', 'post_embed');

      const xhr = new XMLHttpRequest();

      xhr.upload.addEventListener('progress', (e) => {
        if (e.lengthComputable) {
          const percentComplete = (e.loaded / e.total) * 100;
          setUploadProgress(Math.round(percentComplete));
        }
      });

      const uploadPromise = new Promise<{ success: boolean; media: { mediumUrl: string; id: string;[key: string]: any } }>((resolve, reject) => {
        xhr.onload = () => {
          if (xhr.status === 200) {
            const response = JSON.parse(xhr.responseText);
            resolve(response);
          } else {
            let errorMsg = 'Upload failed';
            try {
              const errorData = JSON.parse(xhr.responseText);
              errorMsg = errorData.error || errorMsg;
            } catch {
              // If response is not JSON, use status text
              errorMsg = xhr.statusText || errorMsg;
            }
            reject(new Error(`Upload failed (${xhr.status}): ${errorMsg}`));
          }
        };
        xhr.onerror = () => {
          reject(new Error('Network error - check your internet connection and try again'));
        };
      });

      xhr.open('POST', '/api/media/upload');

      // Add CSRF token header
      const csrfToken = getCsrfToken();
      if (csrfToken) {
        xhr.setRequestHeader('X-CSRF-Token', csrfToken);
      }

      xhr.send(formData);

      const response = await uploadPromise;

      const textarea = textareaRef.current;
      if (textarea && response.success && response.media?.mediumUrl) {
        const start = textarea.selectionStart;
        const end = textarea.selectionEnd;
        const value = textarea.value;

        const imageMarkdown = `![${fileToUpload.name}](${response.media.mediumUrl})`;
        const newValue = value.substring(0, start) + imageMarkdown + value.substring(end);

        setContent(newValue);

        setTimeout(() => {
          textarea.focus();
          const newCursorPos = start + imageMarkdown.length;
          textarea.selectionStart = textarea.selectionEnd = newCursorPos;
        }, 0);
      } else {
        throw new Error('Upload succeeded but no media URL returned');
      }
    } catch (err: any) {
      setError(err?.message || 'Failed to upload image. Please try again.');
    } finally {
      setUploadingImage(false);
      setUploadProgress(0);
    }
  };

  const handleFileInputChange = (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    if (file) {
      handleImageUpload(file);
    }
    if (fileInputRef.current) {
      fileInputRef.current.value = '';
    }
  };

  const handleDragOver = (e: React.DragEvent) => {
    e.preventDefault();
    e.stopPropagation();
    if (!isDragging) setIsDragging(true);
  };

  const handleDragEnter = (e: React.DragEvent) => {
    e.preventDefault();
    e.stopPropagation();
    setIsDragging(true);
  };

  const handleDragLeave = (e: React.DragEvent) => {
    e.preventDefault();
    e.stopPropagation();
    setIsDragging(false);
  };

  const handleDrop = async (e: React.DragEvent) => {
    e.preventDefault();
    e.stopPropagation();
    setIsDragging(false);

    const files = Array.from(e.dataTransfer.files);
    const imageFiles = files.filter(file => file.type.startsWith('image/'));

    if (imageFiles.length > 0) {
      await handleImageUpload(imageFiles[0]);
    }
  };

  const handleTabKey = (e: React.KeyboardEvent<HTMLTextAreaElement>) => {
    if (e.key === "Tab") {
      e.preventDefault();
      const textarea = textareaRef.current;
      if (!textarea) return;

      const start = textarea.selectionStart;
      const end = textarea.selectionEnd;
      const value = textarea.value;

      if (e.shiftKey) {
        const lineStart = value.lastIndexOf("\n", start - 1) + 1;
        const lineEnd = value.indexOf("\n", end);
        const endPos = lineEnd === -1 ? value.length : lineEnd;

        const lines = value.substring(lineStart, endPos).split("\n");
        const outdentedLines = lines.map(line =>
          line.startsWith("  ") ? line.substring(2) : line
        );

        const newValue =
          value.substring(0, lineStart) +
          outdentedLines.join("\n") +
          value.substring(endPos);

        setContent(newValue);

        setTimeout(() => {
          const diff = value.length - newValue.length;
          textarea.selectionStart = Math.max(lineStart, start - (start === lineStart ? 0 : 2));
          textarea.selectionEnd = Math.max(lineStart, end - diff);
        }, 0);
      } else {
        if (start === end) {
          const newValue = value.substring(0, start) + "  " + value.substring(end);
          setContent(newValue);

          setTimeout(() => {
            textarea.selectionStart = textarea.selectionEnd = start + 2;
          }, 0);
        } else {
          const lineStart = value.lastIndexOf("\n", start - 1) + 1;
          const lineEnd = value.indexOf("\n", end);
          const endPos = lineEnd === -1 ? value.length : lineEnd;

          const lines = value.substring(lineStart, endPos).split("\n");
          const indentedLines = lines.map(line => "  " + line);

          const newValue =
            value.substring(0, lineStart) +
            indentedLines.join("\n") +
            value.substring(endPos);

          setContent(newValue);

          setTimeout(() => {
            textarea.selectionStart = lineStart;
            textarea.selectionEnd = endPos + (lines.length * 2);
          }, 0);
        }
      }
    }
  };

  const insertMarkdown = useCallback((action: string) => {
    const textarea = textareaRef.current;
    if (!textarea) return;
    textarea.focus();

    const value = textarea.value;
    const start = textarea.selectionStart;
    const end = textarea.selectionEnd;
    const selectedText = value.substring(start, end);

    // Replace [from,to) with `text`, preserving native undo (execCommand), then
    // select [selFrom,selTo). Falls back to a state splice if execCommand is
    // unavailable. execCommand fires an input event, so React's onChange keeps
    // `content` in sync.
    const applyEdit = (from: number, to: number, text: string, selFrom: number, selTo: number) => {
      textarea.setSelectionRange(from, to);
      let ok = false;
      try { ok = document.execCommand("insertText", false, text); } catch { ok = false; }
      if (ok) {
        textarea.setSelectionRange(selFrom, selTo);
      } else {
        const nv = textarea.value.substring(0, from) + text + textarea.value.substring(to);
        setContent(nv);
        requestAnimationFrame(() => textarea.setSelectionRange(selFrom, selTo));
      }
    };

    // Wrap the selection with `marker` (e.g. ** ), or toggle it off if already
    // wrapped. With no selection, insert `marker placeholder marker` and select
    // the placeholder so the user can type over it.
    const wrapInline = (marker: string, placeholder: string) => {
      const m = marker.length;
      if (value.substring(start - m, start) === marker && value.substring(end, end + m) === marker) {
        applyEdit(start - m, end + m, selectedText, start - m, end - m); // markers just outside
        return;
      }
      if (selectedText.length >= m * 2 && selectedText.startsWith(marker) && selectedText.endsWith(marker)) {
        const inner = selectedText.slice(m, -m); // markers inside selection
        applyEdit(start, end, inner, start, start + inner.length);
        return;
      }
      const body = selectedText || placeholder;
      applyEdit(start, end, marker + body + marker, start + m, start + m + body.length);
    };

    // Add `prefix` to every line touched by the selection, or remove it if every
    // line already has it (toggle). Selects the affected block afterward.
    const prefixLines = (prefix: string) => {
      const lineStart = value.lastIndexOf("\n", start - 1) + 1;
      const nlAfter = value.indexOf("\n", end);
      const blockEnd = nlAfter === -1 ? value.length : nlAfter;
      const lines = value.substring(lineStart, blockEnd).split("\n");
      const allHave = lines.every((l) => l.startsWith(prefix));
      const block = (allHave ? lines.map((l) => l.slice(prefix.length)) : lines.map((l) => prefix + l)).join("\n");
      applyEdit(lineStart, blockEnd, block, lineStart, lineStart + block.length);
    };

    switch (action) {
      case "bold": return wrapInline("**", "text");
      case "italic": return wrapInline("*", "text");
      case "code": return wrapInline("`", "code");

      case "h1": return prefixLines("# ");
      case "h2": return prefixLines("## ");
      case "h3": return prefixLines("### ");
      case "quote": return prefixLines("> ");
      case "ul": return prefixLines("- ");
      case "ol": return prefixLines("1. ");
      case "tasklist": return prefixLines("- [ ] ");

      case "codeblock": {
        const inner = selectedText || "code here";
        const innerFrom = start + 5; // after "\n```\n"
        return applyEdit(start, end, `\n\`\`\`\n${inner}\n\`\`\`\n`, innerFrom, innerFrom + inner.length);
      }
      case "link": {
        if (selectedText) {
          const urlFrom = start + selectedText.length + 3; // after "[sel]("
          return applyEdit(start, end, `[${selectedText}](url)`, urlFrom, urlFrom + 3); // select "url"
        }
        return applyEdit(start, end, "[link text](url)", start + 1, start + 10); // select "link text"
      }
      case "image":
        return applyEdit(start, end, "![alt](url)", start + 2, start + 5); // select "alt"

      case "table": {
        const h1From = start + 3; // after "\n| "
        return applyEdit(start, end, "\n| Header 1 | Header 2 |\n|----------|----------|\n| Cell 1   | Cell 2   |\n", h1From, h1From + 8);
      }
      case "footnote": {
        if (selectedText) {
          applyEdit(start, end, "[^1]", start + 4, start + 4);
          const len = textarea.value.length;
          return applyEdit(len, len, `\n\n[^1]: ${selectedText}`, len + 6, len + 6);
        }
        return applyEdit(start, end, "[^1]", start + 2, start + 3); // select the "1" to rename
      }
      case "hr": {
        const pos = start + 5;
        return applyEdit(start, end, "\n---\n", pos, pos);
      }
      default:
        return;
    }
  }, []);

  // Cmd/Ctrl+B / I / K formatting shortcuts, then fall through to tab handling.
  const handleKeyDown = useCallback((e: React.KeyboardEvent<HTMLTextAreaElement>) => {
    if ((e.metaKey || e.ctrlKey) && !e.altKey) {
      const k = e.key.toLowerCase();
      if (k === "b") { e.preventDefault(); insertMarkdown("bold"); return; }
      if (k === "i") { e.preventDefault(); insertMarkdown("italic"); return; }
      if (k === "k") { e.preventDefault(); insertMarkdown("link"); return; }
    }
    handleTabKey(e);
  }, [insertMarkdown]);

  const handleEmojiSelect = useCallback((emojiName: string) => {
    const textarea = textareaRef.current;
    if (!textarea) return;

    const start = textarea.selectionStart;
    const end = textarea.selectionEnd;
    const value = textarea.value;
    const emojiText = `:${emojiName}:`;

    const newValue = value.substring(0, start) + emojiText + value.substring(end);
    setContent(newValue);

    setTimeout(() => {
      textarea.focus();
      textarea.selectionStart = textarea.selectionEnd = start + emojiText.length;
    }, 0);
  }, []);

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    const body = content.trim();

    if (!body) {
      setError("Post content is required");
      return;
    }

    setSubmitAttempted(true);
    const titleProblem = validateTitle(title.trim());
    setTitleError(titleProblem);
    if (titleProblem) {
      return;
    }

    setBusy(true);
    setError(null);

    try {
      const payload: Record<string, any> = {
        visibility,
        bodyMarkdown: body
      };

      if (mode === "edit" && initialData?.id) {
        payload.id = initialData.id;
      }

      payload.title = title.trim();

      if (intent) {
        payload.intent = intent;
      }

      // Add metadata if any field is populated
      if (mode === "edit" || mood || listeningTo || reading || drinking || location) {
        payload.metadata = {
          mood: mood.trim() || undefined,
          listeningTo: listeningTo.trim() || undefined,
          reading: reading.trim() || undefined,
          drinking: drinking.trim() || undefined,
          location: location.trim() || undefined,
        };
      }

      payload.isSpoiler = isSpoiler;
      payload.contentWarning = isSpoiler ? contentWarning.trim() || null : null;
      if (mode === "create") {
        // Retries reuse the original id, including after restoring the draft.
        if (attempt.current?.snapshot !== snapshot) attempt.current = { id: crypto.randomUUID(), snapshot };
        payload.publishId = attempt.current.id;
        saveDraft();
      }

      if (selectedRings.length > 0) {
        payload.threadRingIds = selectedRings;
      }

      if (respondingToPrompt) {
        payload.promptId = respondingToPrompt.id;
      }

      if (onSubmit) {
        await onSubmit(payload);
        clearDraft(); // Clear draft on success
      }
    } catch (e: any) {
      setError(e?.message || `Failed to ${mode === "edit" ? "update" : "create"} post`);
    } finally {
      setBusy(false);
    }
  };

  const handleCancel = () => {
    if (onCancel) {
      onCancel();
    } else {
      router.back();
    }
  };

  return (
    <div className="w-full">
      {storageError && <p role="alert">Draft storage is unavailable. Keep a copy before leaving this page.</p>}
      {/* Prompt Response Banner */}
      {respondingToPrompt && (
        <div className="w-full bg-nb-paper border-b-2 border-nb-ink-mid/50 p-4 mb-6">
          <div className="max-w-4xl mx-auto">
            <div className="flex items-center gap-3">
              <PixelIcon name="chat" size={24} className="text-nb-ink" />
              <div>
                <h3 className="text-lg font-bold text-nb-ink mb-1">
                  Responding to Challenge
                </h3>
                <p className="text-nb-ink font-medium">
                  &quot;{respondingToPrompt.title}&quot;
                </p>
                <p className="text-sm text-nb-ink-mid">
                  Your post will be automatically linked to this prompt in the {respondingToPrompt.threadRingSlug} ThreadRing
                </p>
              </div>
            </div>
          </div>
        </div>
      )}

      <form onSubmit={handleSubmit} noValidate className="post-editor-container border-2 border-nb-ink-mid bg-white shadow-nb-sm relative">
        {/* Tab Navigation. On phones Visibility wraps to its own row and the
            bar scrolls away; the toolbar is what sticks. */}
        <div className="border-b border-nb-ink-mid bg-nb-ink-mid/5 px-3 py-2 sm:p-3 flex flex-wrap items-center justify-between gap-x-3 gap-y-2 sm:sticky sm:top-0 z-20">
          <div className="flex items-center gap-2" role="tablist">
            <button
              type="button"
              role="tab"
              aria-selected={activeTab === "write"}
              className="ts-tab inline-flex items-center gap-2 text-sm"
              style={{ minHeight: 44 }}
              onClick={() => setActiveTab("write")}
            >
              <PixelIcon name="edit" size={16} /> Write
            </button>
            <button
              type="button"
              role="tab"
              aria-selected={activeTab === "preview"}
              className="ts-tab inline-flex items-center gap-2 text-sm"
              style={{ minHeight: 44 }}
              onClick={() => setActiveTab("preview")}
            >
              <PixelIcon name="eye" size={16} /> Preview
            </button>
            {
              draftSaved && (
                <span className="ml-2 text-xs text-thread-sage hidden sm:flex items-center animate-fade-in gap-1">
                  <PixelIcon name="check" size={14} /> Draft saved
                </span>
              )
            }
          </div >

          <div className="w-full sm:w-auto">
            <div className="flex flex-col items-stretch sm:items-end gap-1">
              <div className="flex items-center gap-2">
                <label htmlFor="post-visibility" className="text-sm font-medium flex-shrink-0">Visibility:</label>
                <select
                  id="post-visibility"
                  aria-describedby="post-visibility-hint"
                  className="thread-button-secondary btn btn--secondary text-sm flex-1 sm:flex-none min-w-0"
                  value={visibility}
                  onChange={(e) => setVisibility(e.target.value as Visibility)}
                  disabled={busy}
                >
                  {VIS_OPTS.map((v) => (
                    <option key={v} value={v}>
                      {VISIBILITY_LABELS[v]}
                    </option>
                  ))}
                </select>
              </div>
              <p id="post-visibility-hint" className="text-xs text-nb-ink m-0">
                {privateWithRing ? "Just you, but a ring is ticked below." : VISIBILITY_HINTS[visibility]}
              </p>
            </div>
          </div>
        </div >

        {/* Editor Content */}
        < div className="p-4 sm:p-6" >
          {/* Intent + Title Input */}
          < div className="mb-6 space-y-4" >
            {intentStampsEnabled && (
              <div className="flex items-center gap-3">
                <span className="text-base text-nb-ink-mid font-medium">I am</span>
                <select
                  className="thread-button-secondary btn btn--secondary"
                  value={intent || ""}
                  onChange={(e) => setIntent(e.target.value as PostIntent || null)}
                  disabled={busy}
                >
                  <option value="">choose an intent...</option>
                  {INTENT_OPTS.map((o) => (
                    <option key={o.v} value={o.v} title={o.description}>
                      {o.label}
                    </option>
                  ))}
                </select>
              </div>
            )
            }

            <div>
              <input
                type="text"
                className={`form-input w-full border-b-2 bg-transparent p-2 text-3xl font-bold placeholder-gray-300 focus:border-nb-ink-mid focus:outline-none transition-colors ${titleError ? 'border-red-500' : 'border-nb-ink-mid/40'
                  }`}
                placeholder={postTitlesRequired ? "Give your post a title..." : "Post title (optional)"}
                value={title}
                onChange={(e) => setTitle(e.target.value)}
                disabled={busy}
                maxLength={200}
                aria-invalid={!!titleError}
                aria-describedby={titleError ? "post-title-error" : undefined}
              />
              {titleError && (
                <div id="post-title-error" className="text-red-600 text-sm mt-1 font-medium">{titleError}</div>
              )}
            </div>
          </div >

          {activeTab === "write" ? (
            // Its own box, so the toolbar stops sticking once you're past the text
            <div>
              {/* Markdown Toolbar */}
              {/* Phones: one row that scrolls sideways, stuck to the top while you type */}
              <div className="ts-editor-toolbar sticky sm:top-[60px] z-10 border-2 border-nb-ink-mid bg-nb-paper sm:bg-nb-ink-mid/5 p-1 sm:p-2 mb-4 flex flex-nowrap overflow-x-auto sm:flex-wrap sm:overflow-visible gap-1 items-center shadow-md rounded-lg sm:mx-[-8px]">
                {TOOLBAR_ITEMS.map((item) => (
                  <button
                    key={item.action}
                    type="button"
                    className="toolbar-button flex-shrink-0 px-2 py-1.5 border border-transparent hover:border-nb-ink-mid hover:bg-white rounded text-sm font-mono transition-all"
                    onClick={() => insertMarkdown(item.action)}
                    title={item.label}
                    aria-label={item.label}
                    disabled={busy || uploadingImage}
                  >
                    {item.icon}
                  </button>
                ))}

                <EmojiPicker onEmojiSelect={handleEmojiSelect} className="flex-shrink-0" />

                <div className="flex-shrink-0 ml-1 sm:ml-2 border-l border-nb-ink-mid pl-1 sm:pl-2">
                  <button
                    type="button"
                    className="thread-button-secondary btn btn--secondary text-sm whitespace-nowrap disabled:opacity-50 disabled:cursor-not-allowed"
                    style={{ minHeight: 44 }}
                    onClick={() => fileInputRef.current?.click()}
                    title="Upload Image"
                    aria-label="Upload Image"
                    disabled={busy || uploadingImage}
                  >
                    {uploadingImage ? `${uploadProgress}%` : (
                      <span className="flex items-center gap-1">
                        <PixelIcon name="camera" size={16} /> <span className="hidden sm:inline">Upload Image</span>
                      </span>
                    )}
                  </button>
                  <input
                    ref={fileInputRef}
                    type="file"
                    accept="image/*,.heic,.heif"
                    onChange={handleFileInputChange}
                    className="hidden"
                  />
                </div>
              </div>

              {/* Smart URL Shortener */}
              <div className="mb-4">
                <SmartUrlShortener
                  content={content}
                  onContentChange={setContent}
                  className="mb-3"
                />
              </div>

              {/* Markdown Editor */}
              <div className="relative">
                <textarea
                  ref={textareaRef}
                  className={`w-full border border-nb-ink-mid p-3 font-mono text-sm leading-relaxed resize-vertical ${isDragging ? 'border-green-500 border-2 border-dotted border-nb-ink-mid/60 rounded-md' : ''
                    }`}
                  rows={20}
                  // One line, not a wall of Markdown: the toolbar above does the formatting (signup audit #8)
                  placeholder="Write whatever's on your mind. The buttons above do bold, lists, links and pictures."
                  value={content}
                  onChange={(e) => setContent(e.target.value)}
                  onKeyDown={handleKeyDown}
                  onDragOver={handleDragOver}
                  onDragEnter={handleDragEnter}
                  onDragLeave={handleDragLeave}
                  onDrop={handleDrop}
                  disabled={busy || uploadingImage}
                />

                {isDragging && (
                  <div className="absolute inset-0 flex items-center justify-center pointer-events-none">
                    <div className="bg-green-100 border-2 border-green-500 rounded-lg p-4 shadow-lg flex items-center gap-2">
                      <PixelIcon name="camera" size={24} className="text-nb-ink" />
                      <p className="text-nb-ink font-medium">Drop image to upload</p>
                    </div>
                  </div>
                )}

                {uploadingImage && (
                  <div className="absolute bottom-4 right-4 bg-white border-2 border-nb-ink-mid rounded-lg p-3 shadow-lg">
                    <div className="flex items-center gap-2">
                      <div className="animate-spin h-4 w-4 border-2 border-nb-ink-mid/40 border-t-black rounded-full"></div>
                      <span className="text-sm font-medium">Uploading... {uploadProgress}%</span>
                    </div>
                    <div className="mt-2 w-48 bg-gray-200 rounded-full h-2">
                      <div
                        className="upload-progress-bar bg-green-500 h-2 rounded-full transition-all duration-300"
                        style={{ width: `${uploadProgress} % ` }}
                      ></div>
                    </div>
                  </div>
                )}
              </div>

              <div className="text-xs text-nb-ink-mid mt-2 flex items-center gap-1">
                <PixelIcon name="lightbulb" size={14} /> Tips: Use Tab to indent, Shift+Tab to outdent. Drag & drop or click Upload Image to add pictures.
              </div>
            </div>
          ) : (
            <div className="border-2 border-nb-ink-mid p-4 min-h-[400px] bg-white">
              {title && (
                <h1 className="text-2xl font-bold mb-4 pb-2 border-b border-nb-ink-mid/40">
                  {title}
                </h1>
              )}
              <Preview content={previewHtml} />
            </div>
          )}

          {/* Spoiler/Content Warning Section */}
          <div className="mt-6 mb-6 border border-dashed border-thread-sage/40 p-4 bg-thread-cream/30 rounded-lg">
            <div className="flex items-center gap-2 mb-2">
              <PixelIcon name="alert" size={20} className="text-nb-ink" />
              <h3 className="text-sm font-bold text-nb-ink">Content Warning</h3>
            </div>

            <div className="space-y-3">
              <label className="flex items-center gap-2 cursor-pointer">
                <input
                  type="checkbox"
                  checked={isSpoiler}
                  onChange={(e) => {
                    setIsSpoiler(e.target.checked);
                    if (!e.target.checked) {
                      setContentWarning("");
                    }
                  }}
                  disabled={busy}
                  className="w-4 h-4 text-nb-ink rounded focus:ring-orange-500"
                />
                <span className="text-sm text-nb-ink font-medium">
                  Mark this post as containing spoilers
                </span>
              </label>

              {isSpoiler && (
                <div className="mt-2 animate-in slide-in-from-top-2">
                  <input
                    type="text"
                    className="form-input w-full border-2 border-nb-ink-mid p-2 text-sm rounded shadow-sm"
                    placeholder="Warning description (e.g. Episode 5 spoilers, Season 2 finale)"
                    value={contentWarning}
                    onChange={(e) => setContentWarning(e.target.value)}
                    disabled={busy}
                    maxLength={100}
                  />
                  <div className="text-xs text-nb-ink-mid mt-1">
                    This will blur the post content until readers choose to reveal it
                  </div>
                </div>
              )}
            </div>
          </div>

          {/* Journal Metadata Section */}
          <div className="mb-0 border-2 border-nb-ink-mid bg-white shadow-nb-sm">
            <button
              type="button"
              onClick={() => setIsMetadataOpen(!isMetadataOpen)}
              aria-expanded={isMetadataOpen}
              className="ts-bare w-full flex items-center justify-between px-4 hover:bg-nb-ink-mid/5 transition-colors"
              style={{ minHeight: 48 }}
            >
              <div className="flex items-center gap-2">
                <PixelIcon name="script" size={20} />
                <span className="text-sm font-bold text-nb-ink uppercase tracking-wider">Journal Metadata</span>
              </div>
              <PixelIcon name={isMetadataOpen ? "chevron-up" : "chevron-down"} size={16} />
            </button>

            {isMetadataOpen && (
              <div className="p-4 border-t border-gray-100 grid grid-cols-1 sm:grid-cols-2 gap-4 animate-in slide-in-from-top-2">
                <div>
                  <label className="block text-xs font-bold text-nb-ink-mid uppercase mb-1">Mood</label>
                  <div className="flex items-center gap-2 border-b-2 border-nb-ink-mid/40 focus-within:border-nb-ink-mid transition-colors">
                    <PixelIcon name="heart" size={16} className="text-nb-ink-mid" />
                    <input
                      type="text"
                      className="w-full py-1 bg-transparent outline-none text-sm"
                      placeholder="How are you feeling?"
                      value={mood}
                      onChange={(e) => setMood(e.target.value)}
                      disabled={busy}
                    />
                  </div>
                </div>

                <div>
                  <label className="block text-xs font-bold text-nb-ink-mid uppercase mb-1">Listening To</label>
                  <div className="flex items-center gap-2 border-b-2 border-nb-ink-mid/40 focus-within:border-nb-ink-mid transition-colors">
                    <PixelIcon name="music" size={16} className="text-nb-ink-mid" />
                    <input
                      type="text"
                      className="w-full py-1 bg-transparent outline-none text-sm"
                      placeholder="Song, album, or artist"
                      value={listeningTo}
                      onChange={(e) => setListeningTo(e.target.value)}
                      disabled={busy}
                    />
                  </div>
                </div>

                <div>
                  <label className="block text-xs font-bold text-nb-ink-mid uppercase mb-1">Reading</label>
                  <div className="flex items-center gap-2 border-b-2 border-nb-ink-mid/40 focus-within:border-nb-ink-mid transition-colors">
                    <PixelIcon name="article" size={16} className="text-nb-ink-mid" />
                    <input
                      type="text"
                      className="w-full py-1 bg-transparent outline-none text-sm"
                      placeholder="Book or article"
                      value={reading}
                      onChange={(e) => setReading(e.target.value)}
                      disabled={busy}
                    />
                  </div>
                </div>

                <div>
                  <label className="block text-xs font-bold text-nb-ink-mid uppercase mb-1">Drinking</label>
                  <div className="flex items-center gap-2 border-b-2 border-nb-ink-mid/40 focus-within:border-nb-ink-mid transition-colors">
                    <PixelIcon name="drop" size={16} className="text-nb-ink-mid" />
                    <input
                      type="text"
                      className="w-full py-1 bg-transparent outline-none text-sm"
                      placeholder="Coffee, tea, etc."
                      value={drinking}
                      onChange={(e) => setDrinking(e.target.value)}
                      disabled={busy}
                    />
                  </div>
                </div>

                <div className="sm:col-span-2">
                  <label className="block text-xs font-bold text-nb-ink-mid uppercase mb-1">Location</label>
                  <div className="flex items-center gap-2 border-b-2 border-nb-ink-mid/40 focus-within:border-nb-ink-mid transition-colors">
                    <PixelIcon name="map" size={16} className="text-nb-ink-mid" />
                    <input
                      type="text"
                      className="w-full py-1 bg-transparent outline-none text-sm"
                      placeholder="Where are you posting from?"
                      value={location}
                      onChange={(e) => setLocation(e.target.value)}
                      disabled={busy}
                    />
                  </div>
                </div>
              </div>
            )}
          </div>

          {/* ThreadRing Selection - only available during post creation */}
          {
            mode === "create" && (
              <div className="mt-6 border-2 border-nb-ink-mid p-4 bg-nb-paper">
                <div className="flex items-center gap-2 mb-3">
                  <PixelIcon name="link" size={20} />
                  <h3 className="text-base font-semibold text-nb-ink">Share to ThreadRings</h3>
                  {respondingToPrompt ? (
                    <span className="thread-button btn btn--primary text-xs">
                      Auto-selected
                    </span>
                  ) : selectedRings.length > 0 && (
                    <span className="thread-button-secondary btn btn--secondary text-xs">
                      {selectedRings.length} selected
                    </span>
                  )}
                </div>

                {respondingToPrompt && (
                  <div className="mb-3 p-3 border-2 border-dotted border-nb-ink-mid/60 rounded-md rounded-lg">
                    <div className="flex items-center gap-2">
                      <span className="text-sm text-nb-ink">
                        This post will be shared to <strong>{respondingToPrompt.threadRingSlug}</strong> as a prompt response
                      </span>
                    </div>
                  </div>
                )}

                {privateWithRing && (
                  <div role="status" className="mb-3 flex items-start gap-2 border-2 border-dotted border-nb-ink-mid/60 rounded-md p-3 text-sm text-nb-ink">
                    <PixelIcon name="alert" size={16} className="mt-0.5 flex-shrink-0" />
                    <span>
                      This post is set to <strong>Only me</strong>, but rings are shared with their members.
                      Change who can see it, or untick the ring.
                    </span>
                  </div>
                )}

                <div className="border-2 border-nb-ink-mid p-3 bg-white rounded max-h-40 overflow-y-auto">
                  {ringsLoading ? (
                    <LoadingSpinner layout="row" message="Loading your ThreadRings..." className="justify-start" />
                  ) : ringsError ? (
                    <p role="alert" className="text-sm text-nb-ink">
                      Couldn&apos;t load your rings. Try again later.
                    </p>
                  ) : threadRings.length === 0 ? (
                    <p className="text-sm text-nb-ink-mid">
                      You&apos;re not in any rings yet.{" "}
                      <Link href="/threadrings" className="text-nb-ink underline">Find rings to join</Link>
                    </p>
                  ) : (
                    <div className="space-y-2">
                      {threadRings.map((ring) => (
                        <label
                          key={ring.id}
                          className={`checkbox-label flex items-center gap-3 p-2 rounded cursor-pointer transition-all ${selectedRings.includes(ring.slug)
                            ? 'bg-nb-paper border border-nb-ink-mid/50'
                            : 'hover:bg-gray-50 border border-transparent'
                            }`}
                        >
                          <input
                            type="checkbox"
                            checked={selectedRings.includes(ring.slug)}
                            onChange={(e) => {
                              if (e.target.checked) {
                                setSelectedRings([...selectedRings, ring.slug]);
                              } else {
                                setSelectedRings(selectedRings.filter(id => id !== ring.slug));
                              }
                            }}
                            disabled={busy || uploadingImage || !!respondingToPrompt}
                            className={`w-4 h-4 flex-shrink-0 rounded ${respondingToPrompt ? 'opacity-50 cursor-not-allowed' : ''}`}
                          />
                          <div className="flex-1">
                            <span className="font-medium text-nb-ink">{ring.name}</span>
                            {ring.visibility && (
                              <span className="ml-2 text-xs text-nb-ink-mid">({ring.visibility})</span>
                            )}
                          </div>
                          {(ring.role === "owner" || ring.role === "curator") ? (
                            <span className="text-xs text-nb-ink-mid">Host</span>
                          ) : ring.role === "moderator" ? (
                            <span className="text-xs text-nb-ink-mid">Moderator</span>
                          ) : null}
                        </label>
                      ))}
                    </div>
                  )}
                </div>

                {selectedRings.length > 0 && (
                  <div className="mt-3 p-2 bg-nb-paper border border-nb-ink-mid/50 rounded text-sm">
                    <div className="flex items-center gap-1 text-nb-ink">
                      <PixelIcon name="check" size={16} />
                      <span>This post will be shared to <strong>{selectedRings.length}</strong> ThreadRing{selectedRings.length !== 1 ? 's' : ''}</span>
                    </div>
                  </div>
                )}
              </div>
            )
          }
        </div >

        {/* Just above the buttons */}
        {error && (
          <div className="border-t border-nb-ink-mid bg-red-50 p-3">
            <div className="text-red-700 text-sm">{error}</div>
          </div>
        )}

        {/* Action Buttons. Phones: stuck to the bottom of the screen */}
        < div
          className="ts-editor-actions sticky bottom-0 sm:static z-20 border-t border-nb-ink-mid bg-nb-paper sm:bg-nb-ink-mid/5 px-4 pt-3 pb-[calc(0.75rem+env(safe-area-inset-bottom,0px))] sm:p-4 flex items-center justify-between gap-3"
        >
          <button
            type="button"
            className="thread-button-secondary btn btn--secondary"
            onClick={handleCancel}
            disabled={busy}
          >
            Cancel
          </button>

          <div className="flex items-center gap-3 min-w-0">
            {uploadingImage ? (
              <span className="text-sm text-nb-ink-mid" role="status">
                Uploading image… please wait
              </span>
            ) : draftSaved && (
              <span className="sm:hidden text-xs text-thread-sage flex items-center gap-1">
                <PixelIcon name="check" size={14} /> Draft saved
              </span>
            )}
            <button
              type="submit"
              className="thread-button btn btn--primary disabled:opacity-50"
              disabled={busy || uploadingImage || !content.trim()}
            >
              {busy ? `${mode === "edit" ? "Updating" : "Publishing"}…` : (submitLabel || `${mode === "edit" ? "Update" : "Publish"} Post`)}
            </button>
          </div>
        </div >

      </form >
    </div >
  );
}
