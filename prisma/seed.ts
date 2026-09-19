import { randomUUID } from 'node:crypto';
import { PrismaPg } from '@prisma/adapter-pg';
import {
  ContentType,
  MemoryKind,
  MemoryLayer,
  Objective,
  Platform,
  PrismaClient,
  ProductKind,
} from '@prisma/client';
import * as bcrypt from 'bcryptjs';
import 'dotenv/config';

/**
 * Demo data (§34): one user, one brand, one product, one campaign.
 *
 * Idempotent — safe to re-run against an existing database.
 */

const DEMO_EMAIL = 'demo@postos.dev';
const DEMO_PASSWORD = 'postos-demo-password';

async function main(): Promise<void> {
  const connectionString = process.env.DATABASE_URL;
  if (!connectionString) {
    throw new Error('DATABASE_URL is required to seed the database');
  }

  const prisma = new PrismaClient({
    adapter: new PrismaPg({ connectionString }),
  });

  try {
    const user = await prisma.user.upsert({
      where: { email: DEMO_EMAIL },
      update: {},
      create: {
        email: DEMO_EMAIL,
        name: 'Postos Demo',
        passwordHash: await bcrypt.hash(DEMO_PASSWORD, 12),
      },
    });

    const brand = await prisma.brand.upsert({
      where: { slug: 'northwind-audio' },
      update: {},
      create: {
        ownerId: user.id,
        name: 'Northwind Audio',
        slug: 'northwind-audio',
        website: 'https://northwind.example',
        industry: 'Consumer audio hardware',
        description:
          'Northwind Audio builds understated personal audio gear for people who care more about how something sounds and lasts than how loud its branding is.',
        voice:
          'Plain-spoken and specific. Explains the engineering choice rather than the feeling. Never breathless, never salesy.',
        tone: 'confident, dry, warm',
        targetAudience:
          'Adults 25–45 who research before buying, commute daily, and have replaced at least one pair of cheap earbuds out of frustration.',
        valueProps: [
          'Repairable rather than disposable',
          'Tuned for long listening sessions, not showroom demos',
          'Battery life measured honestly, at real volume',
        ],
        keywords: ['audio', 'earbuds', 'headphones', 'commute', 'repairable'],
        bannedWords: ['game-changer', 'revolutionary', 'insane', 'crushing it'],
        bannedTopics: ['competitor teardowns', 'hearing-health medical claims'],
        primaryColor: '#101418',
        secondaryColor: '#F4F1EC',
        accentColor: '#FF5A36',
        fontFamily: 'Inter',
        guidelines: {
          create: [
            {
              category: 'VOICE',
              title: 'No hype vocabulary',
              body: 'Never use hype words. If a claim needs an intensifier to sound impressive, the claim is too weak to make.',
              required: true,
              priority: 100,
            },
            {
              category: 'LEGAL',
              title: 'No health claims',
              body: 'Never imply hearing-health benefits, safety, or medical outcomes of any kind.',
              required: true,
              priority: 100,
            },
            {
              category: 'FORMATTING',
              title: 'Sentence case on image text',
              body: 'On-image subtitles use sentence case. Headlines may be uppercase.',
              required: false,
              priority: 10,
            },
          ],
        },
      },
    });

    const existingProduct = await prisma.product.findFirst({
      where: { brandId: brand.id, name: 'Drift Pro' },
    });

    const product =
      existingProduct ??
      (await prisma.product.create({
        data: {
          brandId: brand.id,
          kind: ProductKind.PRODUCT,
          name: 'Drift Pro',
          tagline: 'Wireless earbuds built to be kept',
          description:
            'Drift Pro is a pair of wireless in-ear monitors with a replaceable battery module, a machined aluminium case, and a tuning aimed at all-day listening rather than demo-floor impact.',
          category: 'Wireless earbuds',
          features: [
            'Replaceable battery module, user-serviceable with a standard driver',
            'Bluetooth 5.3 with multipoint pairing for two devices',
            'Machined aluminium charging case',
            'Four ear-tip sizes in the box',
            'IPX4 water resistance',
          ],
          benefits: [
            'Keeps working after the battery would normally kill a pair of earbuds',
            'Switches between laptop and phone without re-pairing',
            'Comfortable across a full working day',
          ],
          specs: {
            battery: '9 hours per charge, 34 hours with the case',
            bluetooth: '5.3',
            driver: '10mm dynamic',
            weight: '4.8g per bud',
            waterResistance: 'IPX4',
            charging: 'USB-C',
          },
          price: 189,
          currency: 'USD',
          priceNote: 'direct price, excludes tax',
          targetMarket: 'Daily commuters and remote workers replacing failed earbuds',
          proofPoints: [
            'Battery figures measured at 60% volume across 20 units',
            'Two-year warranty covering the battery module',
          ],
          landingUrl: 'https://northwind.example/drift-pro',
        },
      }));

    const existingCampaign = await prisma.campaign.findFirst({
      where: { brandId: brand.id, name: 'Drift Pro launch' },
    });

    const campaign =
      existingCampaign ??
      (await prisma.campaign.create({
        data: {
          brandId: brand.id,
          name: 'Drift Pro launch',
          description:
            'Introduce Drift Pro with the repairability angle as the lead, not the spec sheet.',
          objective: Objective.PRODUCT_LAUNCH,
          platforms: [Platform.INSTAGRAM, Platform.LINKEDIN, Platform.X],
          audience: 'Existing followers plus in-market buyers comparing mid-range earbuds',
          keyMessage:
            'Earbuds that stop being disposable, because the battery is the part you can replace.',
          hashtags: ['#DriftPro', '#repairable'],
          startDate: new Date(),
        },
      }));

    // Seed the semantic memory layer so the very first generation has context.
    // Embeddings are written by MemoryService at runtime; these rows start
    // without one and are still retrievable via the rule-based path.
    const memoryCount = await prisma.memory.count({ where: { brandId: brand.id } });
    if (memoryCount === 0) {
      await prisma.memory.createMany({
        data: [
          {
            brandId: brand.id,
            layer: MemoryLayer.SEMANTIC,
            kind: MemoryKind.BRAND_VOICE,
            content: brand.voice as string,
            importance: 0.9,
          },
          {
            brandId: brand.id,
            layer: MemoryLayer.SEMANTIC,
            kind: MemoryKind.AUDIENCE,
            content: brand.targetAudience as string,
            importance: 0.8,
          },
          ...brand.bannedWords.map((word) => ({
            brandId: brand.id,
            layer: MemoryLayer.SEMANTIC,
            kind: MemoryKind.AVOID_WORD,
            content: `Never use the word or phrase "${word}".`,
            importance: 1,
          })),
        ],
      });
    }

    console.log('Seed complete:');
    console.log(`  user      ${user.email} / ${DEMO_PASSWORD}`);
    console.log(`  brand     ${brand.name} (${brand.id})`);
    console.log(`  product   ${product.name} (${product.id})`);
    console.log(`  campaign  ${campaign.name} (${campaign.id})`);
    console.log('');
    console.log('Try:');
    console.log(
      `  curl -s localhost:3000/auth/login -H 'content-type: application/json' -d '{"email":"${DEMO_EMAIL}","password":"${DEMO_PASSWORD}"}'`,
    );
  } finally {
    await prisma.$disconnect();
  }
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
