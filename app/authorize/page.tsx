import { authorization } from "../../server/oauth";
import Home from "../home";

export default async function Authorize({
  searchParams,
}: {
  searchParams: Promise<Record<string, string | string[] | undefined>>;
}) {
  const request = await authorization(await searchParams);
  if (!request)
    return (
      <main className="consent panel stack">
        <h1>Can’t connect this bot</h1>
        <p>This authorization request is invalid. Start a new connection from Grok Bot.</p>
        <a href="/">Return to GBotMail</a>
      </main>
    );
  return <Home authorization={request} />;
}
