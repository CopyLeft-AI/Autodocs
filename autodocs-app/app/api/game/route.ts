import { NextRequest, NextResponse } from 'next/server';
import { listGameSessions, readScore } from '@/app/lib/server/recordings/game-service';
import { signedIn } from '@/app/lib/server/recordings/http';

export async function GET(request: NextRequest) {
  return signedIn(request, async (user) => {
    const [score, sessions] = await Promise.all([readScore(user.id), listGameSessions(user.id)]);
    return NextResponse.json({ score, sessions });
  });
}
