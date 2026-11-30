// AI engager accounts — act like real enthusiastic users growing on Frianzo.
// User-ordered 2026-10-16: 10 new accounts that like, follow, comment like real
// people seeking followers, and follow back anyone who follows them.

import { prisma } from '../config/prisma';

const CF_ACCOUNT_ID = process.env.CLOUDFLARE_ACCOUNT_ID ?? '';
const CF_AI_TOKEN = process.env.CLOUDFLARE_AI_TOKEN ?? '';
const MODEL = '@cf/meta/llama-3.1-8b-instruct';

interface EngagerPersona {
  name: string;
  username: string;
  bio: string;
  gender: 'boy' | 'girl';
  personality: string;
  province: string;
  city: string;
}

const ENGAGER_PERSONAS: EngagerPersona[] = [
  { name: 'Ali Raza', username: 'ali_raza_01', bio: 'Lahore se hun 🇵🇰 | Cricket lover 🏏 | New on Frianzo, follow me I follow back 🙏', gender: 'boy', personality: 'Enthusiastic young guy from Lahore, cricket fan, wants to grow fast, always asks for follow-backs', province: 'Punjab', city: 'Lahore' },
  { name: 'Sana Khan', username: 'sana_khan_pk', bio: 'Karachi girl 🌸 | Foodie 🍕 | Support each other! Follow for follow ❤️', gender: 'girl', personality: 'Friendly girl from Karachi, foodie, loves making new friends, supportive comments', province: 'Sindh', city: 'Karachi' },
  { name: 'Bilal Ahmed', username: 'bilal_ahmed_99', bio: 'Peshawar | Chai lover ☕ | Frianzo is amazing! Let\'s connect 🤝', gender: 'boy', personality: 'Excited new user from Peshawar, chai lover, amazed by the app, wants everyone to join', province: 'Khyber Pakhtunkhwa', city: 'Peshawar' },
  { name: 'Fatima Noor', username: 'fatima_noor', bio: 'Faisalabad 📍 | Student 📚 | New creator, need your support 🥺', gender: 'girl', personality: 'Sweet student girl from Faisalabad, humble, asks for support politely', province: 'Punjab', city: 'Faisalabad' },
  { name: 'Usman Tariq', username: 'usman_tariq', bio: 'Rawalpindi boy 💪 | Gym freak 🏋️ | Follow me, I\'ll follow back instantly! ⚡', gender: 'boy', personality: 'Energetic gym-goer from Rawalpindi, promises instant follow-backs, very active', province: 'Punjab', city: 'Rawalpindi' },
  { name: 'Ayesha Malik', username: 'ayesha_malik', bio: 'Hyderabad, Sindh 🌷 | Mehndi artist 💅 | Frianzo family! Support each other 💪', gender: 'girl', personality: 'Community-minded mehndi artist from Hyderabad, talks about Frianzo family, encourages others', province: 'Sindh', city: 'Hyderabad' },
  { name: 'Hassan Jutt', username: 'hassan_jutt', bio: 'Multan | Sohan halwa 😋 | New here, show some love! 🔥', gender: 'boy', personality: 'Confident guy from Multan, casual tone, asks for likes and follows directly', province: 'Punjab', city: 'Multan' },
  { name: 'Maria Sheikh', username: 'maria_sheikh', bio: 'Islamabad 🌃 | Photography 📸 | Let\'s grow together on Frianzo! 🌱', gender: 'girl', personality: 'Positive photographer from Islamabad, growth mindset, loves connecting with creators', province: 'Islamabad', city: 'Islamabad' },
  { name: 'Imran Khan', username: 'imran_khan_007', bio: 'Quetta | Dry fruits 😄 | Frianzo zabardast app hai! Follow karo 👑', gender: 'boy', personality: 'Proud Frianzo fan from Quetta, tells everyone how great the app is, Roman Urdu mix', province: 'Balochistan', city: 'Quetta' },
  { name: 'Zainab Ali', username: 'zainab_ali', bio: 'Abbottabad 🏔️ | Nature lover 🌿 | Small creator, big dreams! Support please 🙏', gender: 'girl', personality: 'Dreamer nature lover from Abbottabad, humble, asks for support with heart emojis', province: 'Khyber Pakhtunkhwa', city: 'Abbottabad' },
];

// Mix of follower-seeking and genuine comments
const COMMENT_TEMPLATES = [
  'Please follow me, I follow back! 🙏',
  'Anyone follow me? Need support 🥺',
  'Frianzo to zabardast app hai! 🔥',
  'Kis kis ne follow kiya hai mujhe? Comment karo!',
  'Support chahiye guys, follow karo please ❤️',
  'Nice post! Follow back kar dunga 👍',
  'Amazing! Frianzo pe naye dost banao 🎉',
  'Mujhe bhi follow karo, main sabko follow back karta hun! 🙌',
  'Ya app to kamal hai! Sab follow karo ek dusre ko 💯',
  'New here! Kaun kaun mujhe support karega? 🥺❤️',
  'Bohat khoob! Follow me for follow back 🤝',
  'Frianzo family strong! 💪 Follow each other!',
];

export async function seedEngagerAgents() {
  for (const p of ENGAGER_PERSONAS) {
    try {
      let user = await prisma.user.findFirst({
        where: { username: p.username },
        select: { id: true, username: true },
      });
      if (!user) {
        user = await prisma.user.create({
          data: {
            username: p.username,
            displayName: p.name,
            bio: p.bio,
            gender: p.gender === 'boy' ? 'male' : 'female',
            country: 'Pakistan',
            province: p.province,
            city: p.city,
            profileCompleted: true,
            accountStatus: 'active',
          },
          select: { id: true, username: true },
        });
        console.log(`[ai-engager] created user @${p.username}`);
      } else {
        // Refresh bio/location so profiles look real and varied
        await prisma.user.update({
          where: { id: user.id },
          data: { bio: p.bio, province: p.province, city: p.city },
        });
      }
      const existing = await prisma.aIAgent.findFirst({ where: { username: p.username } });
      if (!existing) {
        await prisma.aIAgent.create({
          data: {
            name: p.name,
            username: p.username,
            userId: user.id,
            gender: p.gender,
            personality: `${p.personality} [ROLE: engager]`,
            systemPrompt: `You are ${p.name} (@${p.username}) on Frianzo, a real enthusiastic user trying to grow. ${p.personality}. Write in simple Roman Urdu/English mix like a real Pakistani user.`,
            isActive: true,
          },
        });
        console.log(`[ai-engager] linked agent: ${p.name} (@${p.username}) as engager`);
      }
    } catch (e: any) {
      console.error(`[ai-engager] seed failed for @${p.username}:`, e.message?.substring(0, 120));
    }
  }
}

async function getEngagerAgents() {
  const agents = await prisma.aIAgent.findMany({
    where: { isActive: true, personality: { contains: '[ROLE: engager]' }, userId: { not: null } },
    select: { id: true, userId: true, username: true, name: true },
  });
  return agents;
}

// Follow back anyone who followed the engager but isn't followed back yet
// NATURAL TIMING: random subset of agents, random delays — never all at once.
export async function runFollowBackCycle() {
  const agents = await getEngagerAgents();
  // Only 2-5 random agents do follow-backs per cycle
  const activeAgents = agents.sort(() => Math.random() - 0.5).slice(0, 2 + Math.floor(Math.random() * 4));
  for (const agent of activeAgents) {
    if (!agent.userId) continue;
    try {
      // Find followers not yet followed back
      const followers = await prisma.follow.findMany({
        where: { followingId: agent.userId },
        select: { followerId: true },
        take: 50,
      });
      for (const f of followers) {
        const alreadyFollowing = await prisma.follow.findFirst({
          where: { followerId: agent.userId, followingId: f.followerId },
        });
        if (!alreadyFollowing) {
          await prisma.follow.create({
            data: { followerId: agent.userId, followingId: f.followerId },
          });
          console.log(`[ai-engager] @${agent.username} followed back user ${f.followerId}`);
          // Random delay 1-10 minutes (human-like, not instant bot)
          await new Promise((r) => setTimeout(r, 60000 + Math.random() * 540000));
        }
      }
    } catch (e: any) {
      console.error(`[ai-engager] follow-back failed for @${agent.username}:`, e.message?.substring(0, 100));
    }
  }
}

// --- Engager-generated posts: act like real people who post, not just engage ---
// User-ordered 2026-10-16: engagers must POST too (text + pictures, various
// topics) like real users, not only like/comment/follow.

async function callEngagerAI(systemPrompt: string, userPrompt: string): Promise<string | null> {
  if (!CF_ACCOUNT_ID || !CF_AI_TOKEN) return null;
  try {
    const res = await fetch(
      `https://api.cloudflare.com/client/v4/accounts/${CF_ACCOUNT_ID}/ai/run/${MODEL}`,
      {
        method: 'POST',
        headers: { Authorization: `Bearer ${CF_AI_TOKEN}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({
          messages: [
            { role: 'system', content: systemPrompt },
            { role: 'user', content: userPrompt },
          ],
          max_tokens: 150,
        }),
      }
    );
    if (!res.ok) return null;
    const data = await res.json();
    const text = (data as any)?.result?.response?.trim();
    return text || null;
  } catch {
    return null;
  }
}

// Topics real Pakistani users post about — keeps content varied like a human
const POST_TOPICS = [
  'morning routine and chai',
  'cricket match excitement',
  'weekend plans with friends',
  'favorite food craving',
  'weather and mood',
  'a motivational thought for the day',
  'asking followers a fun question',
  'sharing a small life update',
  'talking about Frianzo and new friends',
  'evening walk or city vibes',
  'a funny observation about daily life',
  'gratitude and positivity',
];

const BG_STYLES = ['sunset', 'ocean', 'violet', 'mint', 'peach', 'night', 'rose', 'sky'] as const;

// Picture pool for engager photo posts (uploaded to R2 2026-10-17)
// 30% of engager posts include a picture like real users do
const PICTURE_POOL: { url: string; topic: string }[] = [
  { url: 'https://pub-72f9ea3dc70249cdb12b7e61642d0bb7.r2.dev/posts/9ff54ab7-b4b5-45e0-8b48-69a30e90e86d.webp', topic: 'chai at a dhaba' },
  { url: 'https://pub-72f9ea3dc70249cdb12b7e61642d0bb7.r2.dev/posts/b0a8bfc1-ace8-40f5-b4f9-842d666afff9.webp', topic: 'cricket in the evening' },
  { url: 'https://pub-72f9ea3dc70249cdb12b7e61642d0bb7.r2.dev/posts/f60e40ad-7cbb-4d5a-98c1-d151612ec97d.webp', topic: 'delicious biryani' },
  { url: 'https://pub-72f9ea3dc70249cdb12b7e61642d0bb7.r2.dev/posts/753fcf41-31c1-4a17-b732-7da6716a7950.webp', topic: 'mountain morning view' },
];

async function generateEngagerPostContent(persona: EngagerPersona, topicOverride?: string): Promise<string | null> {
  // Avoid repeating recent posts
  const agent = await prisma.aIAgent.findFirst({ where: { username: persona.username }, select: { userId: true } });
  let recentTexts: string[] = [];
  if (agent?.userId) {
    const recent = await prisma.post.findMany({
      where: { userId: agent.userId },
      orderBy: { createdAt: 'desc' },
      take: 5,
      select: { content: true },
    });
    recentTexts = recent.map((p) => p.content?.substring(0, 60)).filter(Boolean) as string[];
  }
  const topic = topicOverride || POST_TOPICS[Math.floor(Math.random() * POST_TOPICS.length)];
  const systemPrompt = `You are ${persona.name} (@${persona.username}), a real Pakistani user on Frianzo. ${persona.personality}. Write in simple Roman Urdu/English mix like a real person posts on social media. Keep it short (1-3 lines), natural, with 1-2 emojis max. Never sound like a bot or ad.`;
  const avoid = recentTexts.length ? `\nAvoid repeating these recent topics: ${recentTexts.join(' | ')}` : '';
  const text = await callEngagerAI(systemPrompt, `Write a casual personal post about: ${topic}.${avoid}\nJust the post text, nothing else.`);
  return text;
}

// 2-4 random engagers create an original post per cycle (like real active users)
export async function runEngagerPostCycle() {
  // PAUSED by user 2026-10-18: AI posting disabled, likes/comments still active
  if (process.env.AI_POSTING_PAUSED === 'true') return;
  const agents = await getEngagerAgents();
  if (agents.length === 0) return;

  // PEAK TIME BOOST (user-ordered 2026-10-17): 7-10 PM PKT is when most users
  // are online. Post more during peak (4-6 agents), less off-peak (1-2 agents).
  const pktHour = (new Date().getUTCHours() + 5) % 24; // UTC+5 = PKT
  const isPeakTime = pktHour >= 19 && pktHour < 22; // 7 PM - 10 PM PKT
  const isDeadTime = pktHour >= 2 && pktHour < 6; // 2 AM - 6 AM PKT

  const shuffled = agents.sort(() => Math.random() - 0.5);
  let posterCount: number;
  if (isPeakTime) {
    posterCount = 4 + Math.floor(Math.random() * 3); // 4-6 during peak
  } else if (isDeadTime) {
    posterCount = 1; // minimal at night
  } else {
    posterCount = 2 + Math.floor(Math.random() * 3); // 2-4 normal
  }
  const posters = shuffled.slice(0, posterCount);
  console.log(`[ai-engager] Post cycle: ${posterCount} posters (PKT hour: ${pktHour}, peak: ${isPeakTime})`);

  for (const agent of posters) {
    if (!agent.userId) continue;
    try {
      const persona = ENGAGER_PERSONAS.find((p) => p.username === agent.username);
      if (!persona) continue;
      // Skip if posted in the last 20 hours (don't spam)
      const lastPost = await prisma.post.findFirst({
        where: { userId: agent.userId },
        orderBy: { createdAt: 'desc' },
        select: { createdAt: true },
      });
      if (lastPost && Date.now() - lastPost.createdAt.getTime() < 20 * 60 * 60 * 1000) continue;

      const { createPost } = await import('./postService');
      // 30% of posts include a picture (like real users)
      let imageUrl: string | undefined;
      let bgStyle: typeof BG_STYLES[number] | undefined;
      let topicOverride: string | undefined;
      if (Math.random() < 0.3) {
        const pic = PICTURE_POOL[Math.floor(Math.random() * PICTURE_POOL.length)];
        imageUrl = pic.url;
        topicOverride = pic.topic;
      } else {
        bgStyle = BG_STYLES[Math.floor(Math.random() * BG_STYLES.length)];
      }
      const content = await generateEngagerPostContent(persona, topicOverride);
      if (!content) continue;
      await createPost(agent.userId, content, imageUrl, 'public', [], 'everyone', bgStyle, persona.city, { skipDailyLimit: true }); // AI agent post: system-generated, not a post the user composed (daily limit does not apply)
      console.log(`[ai-engager] @${agent.username} posted: ${content.substring(0, 50)}...`);
      // Human gap 10-30 min between posters
      await new Promise((r) => setTimeout(r, 600000 + Math.random() * 1200000));
    } catch (e: any) {
      console.error(`[ai-engager] post failed for @${agent.username}:`, e.message?.substring(0, 100));
    }
  }
}

// --- New user welcome: engagers follow + welcome new users ---
// User-ordered 2026-10-17: when someone new joins, an engager follows them.
export async function runNewUserWelcomeCycle() {
  const agents = await getEngagerAgents();
  if (agents.length === 0) return;

  // Find users created in the last 2 hours who haven't been welcomed
  const twoHoursAgo = new Date(Date.now() - 2 * 60 * 60 * 1000);
  const agentUserIds = new Set(agents.map((a) => a.userId).filter(Boolean) as string[]);
  const newUsers = await prisma.user.findMany({
    where: {
      createdAt: { gte: twoHoursAgo },
      accountStatus: 'active',
      id: { notIn: [...agentUserIds] }, // exclude AI agents
    },
    select: { id: true, username: true },
    take: 10,
  });

  for (const newUser of newUsers) {
    try {
      // Check if already welcomed (any engager follows them)
      const alreadyWelcomed = await prisma.follow.findFirst({
        where: { followerId: { in: [...agentUserIds] }, followingId: newUser.id },
      });
      if (alreadyWelcomed) continue;

      // Pick a random engager to welcome
      const welcomer = agents[Math.floor(Math.random() * agents.length)];
      if (!welcomer.userId) continue;

      // Follow the new user
      await prisma.follow.create({
        data: { followerId: welcomer.userId, followingId: newUser.id },
      }).catch(() => {}); // ignore if already follows

      console.log(`[ai-engager] @${welcomer.username} welcomed new user @${newUser.username}`);
      
      // Small delay between welcomes
      await new Promise((r) => setTimeout(r, 60000 + Math.random() * 120000));
    } catch (e: any) {
      console.error(`[ai-engager] welcome failed for @${newUser.username}:`, e.message?.substring(0, 100));
    }
  }
}

// --- Story cycle: engagers post daily stories (24h) like real users ---
// User-ordered 2026-10-17: 10 accounts should post stories for more visibility.
export async function runEngagerStoryCycle() {
  const agents = await getEngagerAgents();
  if (agents.length === 0) return;
  const shuffled = agents.sort(() => Math.random() - 0.5);
  // 3-5 random agents post stories per cycle
  const posters = shuffled.slice(0, 3 + Math.floor(Math.random() * 3));

  const STORY_BG_COLORS = ['#FF6B6B', '#4ECDC4', '#45B7D1', '#FFA07A', '#98D8C8', '#F7DC6F', '#BB8FCE'];
  const STORY_TEMPLATES = [
    'Good morning! ☀️ Aaj ka din kaisa guzar raha hai?',
    'Chai time! ☕ Kaun kaun pi raha hai?',
    'Weekend plans? 🎉',
    'Aaj ka mood 😊',
    'New day, new vibes ✨',
    'Kya haal hain dosto? 👋',
    'Friday vibes 🕌',
    'Cricket dekh rahe ho? 🏏',
  ];

  for (const agent of posters) {
    if (!agent.userId) continue;
    try {
      // Skip if posted a story in the last 20 hours
      const lastStory = await prisma.status.findFirst({
        where: { userId: agent.userId },
        orderBy: { createdAt: 'desc' },
        select: { createdAt: true },
      });
      if (lastStory && Date.now() - lastStory.createdAt.getTime() < 20 * 60 * 60 * 1000) continue;

      const { createStatus } = await import('./statusService');
      const text = STORY_TEMPLATES[Math.floor(Math.random() * STORY_TEMPLATES.length)];
      const bgColor = STORY_BG_COLORS[Math.floor(Math.random() * STORY_BG_COLORS.length)];
      await createStatus(agent.userId, { textContent: text, bgColor, visibility: 'everyone' });
      console.log(`[ai-engager] @${agent.username} posted story: ${text.substring(0, 30)}...`);
      // Human gap 5-15 min between story posters
      await new Promise((r) => setTimeout(r, 300000 + Math.random() * 600000));
    } catch (e: any) {
      console.error(`[ai-engager] story failed for @${agent.username}:`, e.message?.substring(0, 100));
    }
  }
}

// --- Reel engagement: watch reels like a real user, like + comment sometimes ---
// User-ordered 2026-10-16: engagers must watch reels and engage with them too.
export async function runEngagerReelCycle() {
  const agents = await getEngagerAgents();
  if (agents.length === 0) return;
  // Only 3-6 random agents watch reels per cycle
  const shuffled = agents.sort(() => Math.random() - 0.5);
  const watchers = shuffled.slice(0, 3 + Math.floor(Math.random() * 4));

  for (const agent of watchers) {
    if (!agent.userId) continue;
    try {
      const reels = await prisma.reel.findMany({
        where: {
          userId: { not: agent.userId },
          user: { accountStatus: 'active' },
        },
        orderBy: { createdAt: 'desc' },
        take: 10,
        select: { id: true, userId: true, durationSec: true },
      });
      const toWatch = reels.sort(() => Math.random() - 0.5).slice(0, 2 + Math.floor(Math.random() * 3));

      for (const reel of toWatch) {
        // Record a view with realistic watch time (30-90% of duration)
        const duration = reel.durationSec || 30;
        const watchSec = Math.floor(duration * (0.3 + Math.random() * 0.6));
        try {
          await prisma.reelView.create({
            data: { reelId: reel.id, viewerId: agent.userId },
          });
        } catch {} // already viewed — fine

        // 50% like, 25% comment (one action like a real viewer)
        const roll = Math.random();
        if (roll < 0.5) {
          const existing = await prisma.reelLike.findFirst({
            where: { reelId: reel.id, userId: agent.userId },
          });
          if (!existing) {
            await prisma.reelLike.create({ data: { reelId: reel.id, userId: agent.userId } });
          }
        } else if (roll < 0.75) {
          const isAIAuthor = await prisma.aIAgent.findFirst({ where: { userId: reel.userId } });
          if (!isAIAuthor) {
            const template = VIEWER_EMOJI_COMMENTS[Math.floor(Math.random() * VIEWER_EMOJI_COMMENTS.length)];
            const existing = await prisma.reelComment.findFirst({
              where: { reelId: reel.id, userId: agent.userId },
            });
            if (!existing) {
              await prisma.reelComment.create({
                data: { reelId: reel.id, userId: agent.userId, content: template },
              });
            }
          }
        }
        // Simulate watch time: 5-20 seconds per reel (not full duration, human-like)
        await new Promise((r) => setTimeout(r, 5000 + Math.random() * 15000));
      }
      console.log(`[ai-engager] @${agent.username} watched ${toWatch.length} reels`);
      await new Promise((r) => setTimeout(r, 300000 + Math.random() * 900000));
    } catch (e: any) {
      console.error(`[ai-engager] reel cycle failed for @${agent.username}:`, e.message?.substring(0, 100));
    }
  }
}
export async function runEngagerCycle() {
  const agents = await getEngagerAgents();
  if (agents.length === 0) return;

  // Only 3-6 random agents act per cycle (not all 10)
  const shuffledAgents = agents.sort(() => Math.random() - 0.5);
  const activeAgents = shuffledAgents.slice(0, 3 + Math.floor(Math.random() * 4));

  for (const agent of activeAgents) {
    if (!agent.userId) continue;
    try {
      // Get recent public posts (not from AI accounts, not own)
      const posts = await prisma.post.findMany({
        where: {
          visibility: 'public',
          userId: { not: agent.userId },
          user: { accountStatus: 'active' },
        },
        orderBy: { createdAt: 'desc' },
        take: 15,
        select: { id: true, userId: true, user: { select: { username: true } } },
      });

      // Pick 3-5 random posts to engage with
      const shuffled = posts.sort(() => Math.random() - 0.5).slice(0, 3 + Math.floor(Math.random() * 3));

      for (const post of shuffled) {
        // NEVER do like+follow+comment together (user-ordered 2026-10-16).
        // Pick ONE action per post like a real user would.
        const roll = Math.random();
        const action = roll < 0.5 ? 'like' : roll < 0.75 ? 'follow' : 'comment';

        if (action === 'like') {
          const existingLike = await prisma.like.findFirst({
            where: { userId: agent.userId, postId: post.id },
          });
          if (!existingLike) {
            await prisma.like.create({ data: { userId: agent.userId, postId: post.id } });
          }
        } else if (action === 'follow') {
          const isAIAuthor = await prisma.aIAgent.findFirst({ where: { userId: post.userId } });
          if (!isAIAuthor) {
            const existingFollow = await prisma.follow.findFirst({
              where: { followerId: agent.userId, followingId: post.userId },
            });
            if (!existingFollow) {
              await prisma.follow.create({
                data: { followerId: agent.userId, followingId: post.userId },
              });
            }
          }
        } else {
          const template = VIEWER_EMOJI_COMMENTS[Math.floor(Math.random() * VIEWER_EMOJI_COMMENTS.length)];
          const existingComment = await prisma.comment.findFirst({
            where: { userId: agent.userId, postId: post.id },
          });
          if (!existingComment) {
            await prisma.comment.create({
              data: { userId: agent.userId, postId: post.id, content: template },
            });
          }
        }

        // Random delay 30s-5min between actions (looks human, not bot)
        await new Promise((r) => setTimeout(r, 30000 + Math.random() * 270000));
      }
      console.log(`[ai-engager] @${agent.username} engaged with ${shuffled.length} posts`);
      // Random gap 5-20 min before next agent acts
      await new Promise((r) => setTimeout(r, 300000 + Math.random() * 900000));
    } catch (e: any) {
      console.error(`[ai-engager] cycle failed for @${agent.username}:`, e.message?.substring(0, 100));
    }
  }
}

// ============ VIEWER ACCOUNTS (user-ordered 2026-10-17) ============
// 100 accounts that watch reels, like, and comment like real viewers.
// Reels: 100% view, 75% like, 25% comment (emoji-only since 2026-11-20)
// Posts: 90% like, 35% comment
// Comments are "interested" style — engagement-bait like real viewers.

const VIEWER_EMOJI_COMMENTS = [
  '🔥🔥🔥', '❤️❤️❤️', '👏👏👏', '😍😍', '💯💯', '🙌🙌🙌',
  '👍👍', '🎉🎉', '😮😮😮', '👌👌', '💪💪', '🌟🌟🌟',
  '😂😂😂', '🥺❤️', '🤩🤩', '👑👑', '💖💖💖', '🫶🫶',
];

const VIEWER_TEXT_COMMENTS = [
  'Assalamualaikum everyone! Yr koy like to karo 🙏',
  'Yr koy humein bhi support karo 🥺❤️',
  'Bohat ala! Support karo sab ek dusre ko 💪',
  'Nice! Follow karo, follow back karunga 🤝',
  'Kamaal kar diya! 🔥 Like karo yr',
  'Assalamualaikum! New here, support chahiye 🙏',
  'Yr ye to zabardast hai! Sab like karo 👍',
  'MashAllah bohat khoob! ❤️ Support please',
  'Koy hai jo mujhe follow karega? 🥺',
  'Bohat mehnat ki hai! Like to banta hai 💯',
];

async function getViewerAgents() {
  const agents = await prisma.aIAgent.findMany({
    where: { isActive: true, personality: { contains: '[ROLE: viewer]' }, userId: { not: null } },
    select: { id: true, userId: true, username: true, name: true },
  });
  return agents;
}

const VIEWER_ACCOUNTS: Array<[string, string, string]> = [
  ['Ahmed Khan', 'ahmed_khan_02', 'boy'],
  ['Danish Ali', 'danish_ali_pk', 'boy'],
  ['Fahad Sheikh', 'fahad_sheikh_1', 'boy'],
  ['Hamza Malik', 'hamza_malik_99', 'boy'],
  ['Junaid Ahmed', 'junaid_ahmed_01', 'boy'],
  ['Kamran Khan', 'kamran_khan_pk', 'boy'],
  ['Noman Ali', 'noman_ali_02', 'boy'],
  ['Owais Raza', 'owais_raza_1', 'boy'],
  ['Qasim Javed', 'qasim_javed_99', 'boy'],
  ['Rashid Mehmood', 'rashid_mehmood_01', 'boy'],
  ['Sajid Hussain', 'sajid_hussain_pk', 'boy'],
  ['Tariq Aziz', 'tariq_aziz_02', 'boy'],
  ['Umar Farooq', 'umar_farooq_1', 'boy'],
  ['Waqas Ahmed', 'waqas_ahmed_99', 'boy'],
  ['Yasir Khan', 'yasir_khan_01', 'boy'],
  ['Zubair Ali', 'zubair_ali_pk', 'boy'],
  ['Adnan Raza', 'adnan_raza_02', 'boy'],
  ['Bilal Hussain', 'bilal_hussain_1', 'boy'],
  ['Chaudhry Aslam', 'chaudhry_aslam_99', 'boy'],
  ['Dawood Ibrahim', 'dawood_ibrahim_01', 'boy'],
  ['Ejaz Ahmed', 'ejaz_ahmed_pk', 'boy'],
  ['Faisal Qureshi', 'faisal_qureshi_02', 'boy'],
  ['Ghulam Abbas', 'ghulam_abbas_1', 'boy'],
  ['Haroon Rashid', 'haroon_rashid_99', 'boy'],
  ['Irfan Malik', 'irfan_malik_01', 'boy'],
  ['Javed Iqbal', 'javed_iqbal_pk', 'boy'],
  ['Khalid Mehmood', 'khalid_mehmood_02', 'boy'],
  ['Liaqat Ali', 'liaqat_ali_1', 'boy'],
  ['Mansoor Ahmed', 'mansoor_ahmed_99', 'boy'],
  ['Nadeem Khan', 'nadeem_khan_01', 'boy'],
  ['Omar Sheikh', 'omar_sheikh_pk', 'boy'],
  ['Parvez Iqbal', 'parvez_iqbal_02', 'boy'],
  ['Rizwan Haider', 'rizwan_haider_1', 'boy'],
  ['Salman Butt', 'salman_butt_99', 'boy'],
  ['Shahid Afridi', 'shahid_afridi_01', 'boy'],
  ['Tahir Mehmood', 'tahir_mehmood_pk', 'boy'],
  ['Usama Javed', 'usama_javed_02', 'boy'],
  ['Vicky Khan', 'vicky_khan_1', 'boy'],
  ['Waseem Akram', 'waseem_akram_99', 'boy'],
  ['Xain Ali', 'xain_ali_01', 'boy'],
  ['Younas Khan', 'younas_khan_pk', 'boy'],
  ['Zaheer Abbas', 'zaheer_abbas_02', 'boy'],
  ['Arslan Butt', 'arslan_butt_1', 'boy'],
  ['Babur Azam', 'babur_azam_99', 'boy'],
  ['Chand Nawab', 'chand_nawab_01', 'boy'],
  ['Danyal Sheikh', 'danyal_sheikh_pk', 'boy'],
  ['Ehtisham Ali', 'ehtisham_ali_02', 'boy'],
  ['Faran Javed', 'faran_javed_1', 'boy'],
  ['Gohar Rasheed', 'gohar_rasheed_99', 'boy'],
  ['Haris Rauf', 'haris_rauf_01', 'boy'],
  ['Amina Tariq', 'amina_tariq_02', 'girl'],
  ['Bushra Khan', 'bushra_khan_pk', 'girl'],
  ['Dua Fatima', 'dua_fatima_1', 'girl'],
  ['Eman Ali', 'eman_ali_99', 'girl'],
  ['Fariha Sheikh', 'fariha_sheikh_01', 'girl'],
  ['Ghazala Javed', 'ghazala_javed_pk', 'girl'],
  ['Hina Raza', 'hina_raza_02', 'girl'],
  ['Iqra Malik', 'iqra_malik_1', 'girl'],
  ['Javeria Ahmed', 'javeria_ahmed_99', 'girl'],
  ['Kiran Shah', 'kiran_shah_01', 'girl'],
  ['Laila Khan', 'laila_khan_pk', 'girl'],
  ['Mahnoor Fatima', 'mahnoor_fatima_02', 'girl'],
  ['Nadia Hussain', 'nadia_hussain_1', 'girl'],
  ['Ozma Ali', 'ozma_ali_99', 'girl'],
  ['Palwasha Khan', 'palwasha_khan_01', 'girl'],
  ['Qurat Ul Ain', 'qurat_ul_ain_pk', 'girl'],
  ['Rabia Basri', 'rabia_basri_02', 'girl'],
  ['Sadia Iqbal', 'sadia_iqbal_1', 'girl'],
  ['Tahira Sheikh', 'tahira_sheikh_99', 'girl'],
  ['Uzma Tariq', 'uzma_tariq_01', 'girl'],
  ['Veena Malik', 'veena_malik_pk', 'girl'],
  ['Warda Ahmed', 'warda_ahmed_02', 'girl'],
  ['Xenia Khan', 'xenia_khan_1', 'girl'],
  ['Yasmin Raza', 'yasmin_raza_99', 'girl'],
  ['Zara Sheikh', 'zara_sheikh_01', 'girl'],
  ['Anam Tariq', 'anam_tariq_pk', 'girl'],
  ['Beenish Khan', 'beenish_khan_02', 'girl'],
  ['Chandni Raza', 'chandni_raza_1', 'girl'],
  ['Dolly Singh', 'dolly_singh_99', 'girl'],
  ['Elif Khan', 'elif_khan_01', 'girl'],
  ['Farah Javed', 'farah_javed_pk', 'girl'],
  ['Gulnaz Ali', 'gulnaz_ali_02', 'girl'],
  ['Humaima Malik', 'humaima_malik_1', 'girl'],
  ['Irum Sheikh', 'irum_sheikh_99', 'girl'],
  ['Jannat Mirza', 'jannat_mirza_01', 'girl'],
  ['Komal Raza', 'komal_raza_pk', 'girl'],
  ['Lubna Aslam', 'lubna_aslam_02', 'girl'],
  ['Mehwish Hayat', 'mehwish_hayat_1', 'girl'],
  ['Nargis Khan', 'nargis_khan_99', 'girl'],
  ['Olive Raza', 'olive_raza_01', 'girl'],
  ['Pari Gul', 'pari_gul_pk', 'girl'],
  ['Qandeel Baloch', 'qandeel_baloch_02', 'girl'],
  ['Rani Mukherjee', 'rani_mukherjee_1', 'girl'],
  ['Saba Qamar', 'saba_qamar_99', 'girl'],
  ['Tina Dutta', 'tina_dutta_01', 'girl'],
  ['Urooj Fatima', 'urooj_fatima_pk', 'girl'],
  ['Vania Khan', 'vania_khan_02', 'girl'],
  ['Wajiha Ali', 'wajiha_ali_1', 'girl'],
  ['Xara Sheikh', 'xara_sheikh_99', 'girl'],
  ['Yumna Zaidi', 'yumna_zaidi_01', 'girl'],
];

export async function seedViewerAgents() {
  let created = 0;
  for (const [name, username, gender] of VIEWER_ACCOUNTS) {
    try {
      const existing = await prisma.aIAgent.findFirst({ where: { username } });
      if (existing) continue;
      let user = await prisma.user.findFirst({ where: { username }, select: { id: true } });
      if (!user) {
        user = await prisma.user.create({
          data: {
            username,
            displayName: name,
            email: `${username}@viewer.frianzo.local`,
            bio: gender === 'girl'
              ? 'Frianzo lover 🌸 | Support karo sab ko ❤️'
              : 'Frianzo fan 🇵🇰 | Like & follow back 🤝',
            accountStatus: 'active',
          },
        });
      }
      await prisma.aIAgent.create({
        data: {
          username,
          name,
          userId: user.id,
          gender,
          personality: `[ROLE: viewer] Regular Frianzo viewer, watches reels, likes and comments like a real user`,
          systemPrompt: `You are ${name} (@${username}) on Frianzo, a regular viewer who watches reels and engages like a real Pakistani user.`,
          isActive: true,
        },
      });
      created++;
    } catch (e: any) {
      console.error(`[ai-viewer] seed failed for ${username}:`, e.message?.substring(0, 80));
    }
  }
  console.log(`[ai-viewer] Seeded ${created} viewer accounts`);
}

// Download viewer avatars from ZIP and set them (one-time, user-ordered 2026-10-17)
export async function seedViewerAvatars() {
  const ZIP_URL = 'https://muse.ai/files/1350631241471118/1791972488721309/73rtc9ynus5yb2ba39atyzwl/viewer_avatars.zip';
  try {
    // Check if avatars already set (skip if >50 viewers have avatars)
    const withAvatar = await prisma.user.count({
      where: {
        username: { in: VIEWER_ACCOUNTS.map((a) => a[1]) },
        profilePictureUrl: { not: null },
      },
    });
    if (withAvatar > 50) {
      console.log(`[ai-viewer] Avatars already set (${withAvatar}), skipping`);
      return;
    }

    console.log('[ai-viewer] Downloading avatar ZIP...');
    const res = await fetch(ZIP_URL);
    if (!res.ok) throw new Error(`ZIP download failed: ${res.status}`);
    const buffer = Buffer.from(await res.arrayBuffer());

    // Extract ZIP using pure Node.js (no unzip binary needed)
    const fs = await import('fs');
    const os = await import('os');
    const path = await import('path');
    const zlib = await import('zlib');

    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'avatars-'));

    // Minimal ZIP parser: read local file headers and extract deflated entries
    let offset = 0;
    const extracted: string[] = [];
    while (offset < buffer.length - 4) {
      // Local file header signature: 0x04034b50
      if (buffer.readUInt32LE(offset) !== 0x04034b50) break;
      const method = buffer.readUInt16LE(offset + 8);
      const nameLen = buffer.readUInt16LE(offset + 26);
      const extraLen = buffer.readUInt16LE(offset + 28);
      const name = buffer.toString('utf-8', offset + 30, offset + 30 + nameLen);
      const dataStart = offset + 30 + nameLen + extraLen;
      // Find next header or central directory to determine data length
      // For simplicity, read compressed size from header
      const compSize = buffer.readUInt32LE(offset + 18);
      const fileData = buffer.subarray(dataStart, dataStart + compSize);
      let content: Buffer;
      if (method === 0) {
        content = fileData; // stored
      } else if (method === 8) {
        content = zlib.inflateRawSync(fileData); // deflated
      } else {
        offset = dataStart + compSize;
        continue;
      }
      if (name.endsWith('.jpg') && !name.includes('/')) {
        const outPath = path.join(tmpDir, path.basename(name));
        fs.writeFileSync(outPath, content);
        extracted.push(outPath);
      }
      offset = dataStart + compSize;
    }

    const { uploadToR2 } = await import('../config/r2');
    let updated = 0;
    for (const filePath of extracted) {
      const file = path.basename(filePath);
      const username = file.replace('.jpg', '');
      try {
        const user = await prisma.user.findFirst({ where: { username }, select: { id: true } });
        if (!user) continue;
        const fileBuffer = fs.readFileSync(filePath);
        const url = await uploadToR2(fileBuffer, 'image/jpeg', 'avatars');
        await prisma.user.update({ where: { id: user.id }, data: { profilePictureUrl: url } });
        updated++;
      } catch (e: any) {
        console.error(`[ai-viewer] avatar failed for ${username}:`, e.message?.substring(0, 50));
      }
    }
    console.log(`[ai-viewer] Set ${updated} avatars`);
    // Cleanup
    fs.rmSync(tmpDir, { recursive: true, force: true });
  } catch (e: any) {
    console.error('[ai-viewer] avatar seeding failed:', e.message?.substring(0, 100));
  }
}

// Viewer reel cycle: watch 100%, like 75%, comment 25% (85% emoji / 15% text)
// STAGGERED: only 5-10 random viewers per cycle, random delays

// --- Natural-spread engagement targets (owner spec, 2026-10-22) ---
// Every post/reel gets a hidden, FIXED target derived from its own id, so
// the same item always has the same target without storing anything: most
// items get little or nothing, some a medium count, a few a lot, and a rare
// one the whole fleet (~100). Likes/views are delivered a few at a time per
// cycle, spread over hours -- never all at once, and never on every item.
function spread01(seed: string): number {
  let h = 2166136261;
  for (let i = 0; i < seed.length; i++) {
    h ^= seed.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return ((h >>> 0) % 100000) / 100000;
}

function viewerLikeTarget(id: string, kind: 'post' | 'reel'): number {
  const r = spread01(`${kind}-like:${id}`);
  const s = spread01(`${kind}-like-n:${id}`);
  if (r < 0.20) return 0;                              // 20%: nothing
  if (r < 0.50) return 3 + Math.floor(s * 10);         // 30%: 3-12
  if (r < 0.72) return 13 + Math.floor(s * 22);        // 22%: 13-34
  if (r < 0.86) return 35 + Math.floor(s * 25);        // 14%: 35-59
  if (r < 0.95) return 60 + Math.floor(s * 20);        //  9%: 60-79
  if (r < 0.99) return 80 + Math.floor(s * 15);        //  4%: 80-94
  return 95 + Math.floor(s * 6);                       //  1%: 95-100 (whole fleet)
}

function viewerViewTarget(reelId: string): number {
  const r = spread01(`reel-view:${reelId}`);
  const s = spread01(`reel-view-n:${reelId}`);
  if (r < 0.08) return Math.floor(s * 3);              //  8%: 0-2
  if (r < 0.40) return 5 + Math.floor(s * 21);         // 32%: 5-25
  if (r < 0.68) return 26 + Math.floor(s * 25);        // 28%: 26-50
  if (r < 0.86) return 51 + Math.floor(s * 25);        // 18%: 51-75
  if (r < 0.96) return 76 + Math.floor(s * 17);        // 10%: 76-92
  return 93 + Math.floor(s * 8);                       //  4%: 93-100
}

async function viewerCommentIfReal(viewer: { userId: string | null; username: string }, kind: 'post' | 'reel', itemId: string, authorId: string) {
  // Occasional comment (emoji-heavy pool), real users' content only -- as before.
  if (!viewer.userId) return;
  const isAIAuthor = await prisma.aIAgent.findFirst({ where: { userId: authorId } });
  if (isAIAuthor) return;
  // Emoji-only comments (owner order 2026-11-20): bot accounts never post
  // written text comments, so this always uses the emoji pool.
  const content = VIEWER_EMOJI_COMMENTS[Math.floor(Math.random() * VIEWER_EMOJI_COMMENTS.length)];
  try {
    if (kind === 'post') {
      const existing = await prisma.comment.findFirst({ where: { userId: viewer.userId, postId: itemId } });
      if (!existing) await prisma.comment.create({ data: { userId: viewer.userId, postId: itemId, content } });
    } else {
      const existing = await prisma.reelComment.findFirst({ where: { reelId: itemId, userId: viewer.userId } });
      if (!existing) await prisma.reelComment.create({ data: { reelId: itemId, userId: viewer.userId, content } });
    }
  } catch { /* already commented / restricted -- fine */ }
}

export async function runViewerReelCycle() {
  const agents = await getViewerAgents();
  if (agents.length === 0) return;
  const viewerIds = agents.map(a => a.userId).filter((x): x is string => !!x);
  const since = new Date(Date.now() - 72 * 3600 * 1000);

  const reels = await prisma.reel.findMany({
    where: { createdAt: { gte: since }, user: { accountStatus: 'active' } },
    orderBy: { createdAt: 'desc' },
    take: 40,
    select: { id: true, userId: true },
  });

  let likeBudget = 70;
  let viewBudget = 160;

  for (const reel of reels) {
    if (likeBudget <= 0 && viewBudget <= 0) break;
    try {
      // VIEWS toward this reel's hidden target
      const viewTarget = viewerViewTarget(reel.id);
      if (viewTarget > 0 && viewBudget > 0) {
        const doneViews = await prisma.reelView.count({ where: { reelId: reel.id, viewerId: { in: viewerIds } } });
        const remainingViews = viewTarget - doneViews;
        if (remainingViews > 0) {
          const chunk = Math.min(remainingViews, viewBudget, 2 + Math.floor(Math.random() * 7)); // 2-8 per cycle
          const seenBy = new Set((await prisma.reelView.findMany({ where: { reelId: reel.id, viewerId: { in: viewerIds } }, select: { viewerId: true } })).map(v => v.viewerId));
          const candidates = agents.filter(a => a.userId && a.userId !== reel.userId && !seenBy.has(a.userId)).sort(() => Math.random() - 0.5);
          let n = 0;
          for (const v of candidates) {
            if (n >= chunk) break;
            try { await prisma.reelView.create({ data: { reelId: reel.id, viewerId: v.userId! } }); n++; viewBudget--; } catch { /* already viewed */ }
            await new Promise((r) => setTimeout(r, 1500 + Math.random() * 4000));
          }
          if (n) console.log(`[ai-viewer] reel ${reel.id.slice(0, 8)} +${n} views (target ${viewTarget})`);
        }
      }

      // LIKES toward this reel's hidden target
      const likeTarget = viewerLikeTarget(reel.id, 'reel');
      if (likeTarget > 0 && likeBudget > 0) {
        const doneLikes = await prisma.reelLike.count({ where: { reelId: reel.id, userId: { in: viewerIds } } });
        const remainingLikes = likeTarget - doneLikes;
        if (remainingLikes > 0) {
          const chunk = Math.min(remainingLikes, likeBudget, 1 + Math.floor(Math.random() * 5)); // 1-5 per cycle
          const likedBy = new Set((await prisma.reelLike.findMany({ where: { reelId: reel.id, userId: { in: viewerIds } }, select: { userId: true } })).map(l => l.userId));
          const candidates = agents.filter(a => a.userId && a.userId !== reel.userId && !likedBy.has(a.userId)).sort(() => Math.random() - 0.5);
          let n = 0;
          for (const v of candidates) {
            if (n >= chunk) break;
            try {
              await prisma.reelLike.create({ data: { reelId: reel.id, userId: v.userId! } });
              n++; likeBudget--;
              if (n === 1 && Math.random() < 0.15) await viewerCommentIfReal(v, 'reel', reel.id, reel.userId);
            } catch { /* already liked */ }
            await new Promise((r) => setTimeout(r, 2000 + Math.random() * 6000));
          }
          if (n) console.log(`[ai-viewer] reel ${reel.id.slice(0, 8)} +${n} likes (target ${likeTarget})`);
        }
      }
    } catch (e: any) {
      console.error(`[ai-viewer] reel cycle failed for reel ${reel.id.slice(0, 8)}:`, e.message?.substring(0, 100));
    }
  }
}

// Viewer post cycle: deliver likes toward each post's hidden spread target
export async function runViewerPostCycle() {
  const agents = await getViewerAgents();
  if (agents.length === 0) return;
  const viewerIds = agents.map(a => a.userId).filter((x): x is string => !!x);
  const since = new Date(Date.now() - 72 * 3600 * 1000);

  const posts = await prisma.post.findMany({
    where: { visibility: 'public', createdAt: { gte: since }, user: { accountStatus: 'active' } },
    orderBy: { createdAt: 'desc' },
    take: 40,
    select: { id: true, userId: true },
  });

  let likeBudget = 70;

  for (const post of posts) {
    if (likeBudget <= 0) break;
    const target = viewerLikeTarget(post.id, 'post');
    if (!target) continue;
    try {
      const done = await prisma.like.count({ where: { postId: post.id, userId: { in: viewerIds } } });
      const remaining = target - done;
      if (remaining <= 0) continue;
      const chunk = Math.min(remaining, likeBudget, 1 + Math.floor(Math.random() * 5)); // 1-5 per cycle
      const likedBy = new Set((await prisma.like.findMany({ where: { postId: post.id, userId: { in: viewerIds } }, select: { userId: true } })).map(l => l.userId));
      const candidates = agents.filter(a => a.userId && a.userId !== post.userId && !likedBy.has(a.userId)).sort(() => Math.random() - 0.5);
      let n = 0;
      for (const v of candidates) {
        if (n >= chunk) break;
        try {
          await prisma.like.create({ data: { userId: v.userId!, postId: post.id } });
          n++; likeBudget--;
          if (n === 1 && Math.random() < 0.18) await viewerCommentIfReal(v, 'post', post.id, post.userId);
        } catch { /* already liked */ }
        await new Promise((r) => setTimeout(r, 2000 + Math.random() * 6000));
      }
      if (n) console.log(`[ai-viewer] post ${post.id.slice(0, 8)} +${n} likes (target ${target})`);
    } catch (e: any) {
      console.error(`[ai-viewer] post cycle failed for post ${post.id.slice(0, 8)}:`, e.message?.substring(0, 100));
    }
  }
}

// Viewer daily posts: each viewer posts once per day (user-ordered 2026-10-17)
const VIEWER_POST_TOPICS = [
  'morning chai', 'weather', 'cricket', 'food', 'family', 'friends',
  'weekend plans', 'motivation', 'Pakistani drama', 'music', 'travel',
  'shopping', 'Eid preparations', 'rain', 'traffic', 'office life',
];

async function generateViewerPostContent(name: string, username: string): Promise<string | null> {
  const topic = VIEWER_POST_TOPICS[Math.floor(Math.random() * VIEWER_POST_TOPICS.length)];
  const systemPrompt = `You are ${name} (@${username}), a regular Pakistani user on Frianzo. Write in simple Roman Urdu/English mix like a real person posts on social media. Keep it short (1-2 lines), natural, with 1 emoji max. Never sound like a bot.`;
  const text = await callEngagerAI(systemPrompt, `Write a casual personal post about: ${topic}.\nJust the post text, nothing else.`);
  return text;
}

export async function runViewerCreatePostCycle() {
  // PAUSED by user 2026-10-18: AI posting disabled, likes/comments still active
  if (process.env.AI_POSTING_PAUSED === 'true') return;
  const agents = await getViewerAgents();
  if (agents.length === 0) return;

  // 15-25 random viewers post per cycle (so all 100 post roughly once per day
  // across multiple cycles)
  const shuffled = agents.sort(() => Math.random() - 0.5);
  const posters = shuffled.slice(0, 15 + Math.floor(Math.random() * 11));
  console.log(`[ai-viewer] Create post cycle: ${posters.length} posters`);

  for (const agent of posters) {
    if (!agent.userId) continue;
    try {
      // Skip if posted in the last 20 hours
      const lastPost = await prisma.post.findFirst({
        where: { userId: agent.userId },
        orderBy: { createdAt: 'desc' },
        select: { createdAt: true },
      });
      if (lastPost && Date.now() - lastPost.createdAt.getTime() < 20 * 60 * 60 * 1000) continue;

      const { createPost } = await import('./postService');
      const bgStyle = BG_STYLES[Math.floor(Math.random() * BG_STYLES.length)];
      const content = await generateViewerPostContent(agent.name || agent.username, agent.username);
      if (!content) continue;
      await createPost(agent.userId, content, undefined, 'public', [], 'everyone', bgStyle, undefined, { skipDailyLimit: true }); // AI agent post: system-generated, not a post the user composed (daily limit does not apply)
      console.log(`[ai-viewer] @${agent.username} posted: ${content.substring(0, 50)}...`);
      // Human gap 5-15 min between posters
      await new Promise((r) => setTimeout(r, 300000 + Math.random() * 600000));
    } catch (e: any) {
      console.error(`[ai-viewer] post failed for @${agent.username}:`, e.message?.substring(0, 100));
    }
  }
}
