import AuditResults from "./audit-results";

export default async function AuditPage({ params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  return <AuditResults id={id} />;
}
