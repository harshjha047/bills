"use client";

import { useCallback, useState } from "react";
import SearchScreen from "./search-screen";
import UploadForm from "./upload-form";

export default function DocumentsClient(props: { maxUploadMb: number; maxZipMb: number }) {
  // Bumped when an upload or import finishes, so search results refresh.
  const [version, setVersion] = useState(0);
  const refresh = useCallback(() => setVersion((v) => v + 1), []);
  return (
    <>
      <details className="upload-panel">
        <summary>Upload bills (PDF or ZIP)</summary>
        <UploadForm {...props} onChange={refresh} />
      </details>
      <SearchScreen version={version} />
    </>
  );
}
