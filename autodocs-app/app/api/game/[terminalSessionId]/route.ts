import { NextRequest, NextResponse } from 'next/server';
import { answerQuestion, listAnswered } from '@/app/lib/server/recordings/game-service';
import { readBody, requireUuid, signedIn } from '@/app/lib/server/recordings/http';

type Context = { params: Promise<{ terminalSessionId: string }> };

export async function GET(request: NextRequest, { params }: Context) {
  return signedIn(request, async (user) => NextResponse.json({ answered: await listAnswered(user.id, requireUuid((await params).terminalSessionId)) }));
}

export async function POST(request: NextRequest, { params }: Context) {
  return signedIn(request, async (user) => {
    const sessionId = requireUuid((await params).terminalSessionId);
    return NextResponse.json(await answerQuestion(user, sessionId, await readBody(request)));
  });
}
