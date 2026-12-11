import Home from "../../home";
import { notFound } from "next/navigation";
import { z } from "zod";

export default async function SetupPage({ params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  if (!z.uuid().safeParse(id).success) notFound();
  return <Home setupId={id} />;
}
