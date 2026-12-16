import { UploadedFile } from "@/types";

export default function FileChip({
  file,
  onRemove,
}: {
  file: UploadedFile;
  onRemove: (id: string) => void;
}) {
  return (
    <div className="flex max-w-full items-center gap-2 rounded-md border border-teal-500/30 bg-teal-500/10 py-1 pl-2.5 pr-1 text-xs text-teal-100">
      <span className="h-1.5 w-1.5 shrink-0 rounded-full bg-teal-300" />
      <span className="truncate">{file.file_name}</span>
      <button
        type="button"
        onClick={() => onRemove(file.file_id)}
        aria-label={`Exclude ${file.file_name} from this chat`}
        title="Exclude from this chat"
        className="rounded p-1 text-teal-300 transition-colors hover:bg-red-500/10 hover:text-red-300 focus-visible:outline-2 focus-visible:outline-teal-400"
      >
        <svg viewBox="0 0 16 16" className="h-3 w-3" aria-hidden="true" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round">
          <path d="M3.5 3.5l9 9M12.5 3.5l-9 9" />
        </svg>
      </button>
    </div>
  );
}
