import DocumentsClient from "./documents-client";

export default function DocumentsPage() {
  return (
    <DocumentsClient
      maxUploadMb={Number(process.env.MAX_UPLOAD_MB ?? 25)}
      maxZipMb={Number(process.env.MAX_ZIP_UPLOAD_MB ?? 500)}
    />
  );
}
