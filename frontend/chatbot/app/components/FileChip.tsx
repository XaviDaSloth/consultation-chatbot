import { UploadedFile } from "@/types";

export default function FileChip({
  file,
  onRemove,
}: {
  file: UploadedFile;
  onRemove: (id: string) => void;
}) {
  return (
    <div className="flex max-w-60 items-center gap-1.5 rounded-md border border-line bg-surface py-1 pl-2 pr-1 text-xs text-ink">
      <svg viewBox="0 0 16 16" className="h-3.5 w-3.5 shrink-0 text-brand" aria-hidden="true" fill="none" stroke="currentColor" strokeWidth="1.4" strokeLinejoin="round">
        <path d="M4 1.75h5.5L12.5 4.75v9.5h-8.5z" />
        <path d="M9.5 1.75v3h3" />
      </svg>
      <span className="truncate">{file.file_name}</span>
      <button
        type="button"
        onClick={() => onRemove(file.file_id)}
        aria-label={`Exclude ${file.file_name} from this chat`}
        title="Exclude from this chat"
        className="rounded p-1 text-muted transition-colors hover:bg-paper hover:text-danger"
      >
        <svg viewBox="0 0 16 16" className="h-3 w-3" aria-hidden="true" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round">
          <path d="M3.5 3.5l9 9M12.5 3.5l-9 9" />
        </svg>
      </button>
    </div>
  );
}
