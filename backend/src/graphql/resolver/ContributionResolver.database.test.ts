// AI-GENERATED — not an architecture reference
import { ApolloServerTestClient, cleanDB, resetToken, testEnvironment } from '@test/helpers'
import {
  AppDatabase,
  ContributionsSelect,
  contributionMessagesTable,
  contributionsTable,
  DbUser,
  dbWaitUntilRowLockAwaited,
  drizzleDb,
  transactionsTable,
} from 'database'
import { eq } from 'drizzle-orm'
import { DocumentNode } from 'graphql'
import { GradidoUnit } from 'shared'
import { userFactoryDrizzle } from '@/seeds/factory/user'
import {
  adminCreateContributionMessage,
  adminDeleteContribution,
  adminUpdateContribution,
  confirmContribution,
  createContribution,
  createContributionMessage,
  deleteContribution,
  denyContribution,
  login,
  updateContribution,
} from '@/seeds/graphql/mutations'
import { bibiBloxberg } from '@/seeds/users/bibi-bloxberg'
import { peterLustig } from '@/seeds/users/peter-lustig'

/**
 * Two requests at one contribution, through Apollo against the database: whoever comes second
 * waits for the first, decides on what it left, and writes the columns of its own change only.
 * bibi files the contribution, peter is the moderation. What each request does by itself is in
 * ContributionResolver.test.ts and ContributionMessageResolver.test.ts.
 */
// No mail leaves.
jest.mock('core', () => ({
  __esModule: true,
  ...jest.requireActual('core'),
  sendAddedContributionMessageEmail: jest.fn(),
  sendContributionChangedByModeratorEmail: jest.fn(),
  sendContributionConfirmedEmail: jest.fn(),
  sendContributionDeletedEmail: jest.fn(),
  sendContributionDeniedEmail: jest.fn(),
}))

const BIBI = 'bibi@bloxberg.de'
const PETER = 'peter@lustig.de'
const NOW = new Date().toString()
const filed = { amount: '40', memo: 'Beete im Gemeinschaftsgarten gejätet', contributionDate: NOW }
const changedMemo = 'Beete gejätet und gegossen'

let mutate: ApolloServerTestClient['mutate']
let peter: DbUser
let id: number

const signInAs = async (email: string): Promise<void> => {
  resetToken()
  const { errors } = await mutate({ mutation: login, variables: { email, password: 'Aa12345_' } })
  expect(errors).toBeUndefined()
}
const theOne = () => eq(contributionsTable.id, id)
const stored = async (): Promise<ContributionsSelect> =>
  (await drizzleDb().select().from(contributionsTable).where(theOne()))[0]

/**
 * Sends the request while another transaction holds the row of the contribution, and lets that one
 * write `meanwhile` once the request waits for it. Returns the answer, and the row the request found.
 */
const sentMeanwhile = async (
  mutation: DocumentNode,
  variables: object,
  meanwhile: Partial<ContributionsSelect>,
) => {
  const { waiting, found } = await drizzleDb().transaction(async (tx) => {
    await tx.select().from(contributionsTable).where(theOne()).for('update')
    const waiting = mutate({ mutation, variables })
    await dbWaitUntilRowLockAwaited('contributions')
    await tx.update(contributionsTable).set(meanwhile).where(theOne())
    const [found] = await tx.select().from(contributionsTable).where(theOne())
    // wrapped: returned bare it would be awaited in here, before the commit it waits for
    return { waiting, found }
  })
  return { answer: await waiting, found }
}

beforeAll(async () => {
  mutate = (await testEnvironment()).mutate
  await cleanDB()
  await userFactoryDrizzle(bibiBloxberg)
  peter = await userFactoryDrizzle(peterLustig)
})

beforeEach(async () => {
  await drizzleDb().delete(contributionMessagesTable)
  await drizzleDb().delete(contributionsTable)
  await drizzleDb().delete(transactionsTable)
  await signInAs(BIBI)
  const { data, errors } = await mutate({ mutation: createContribution, variables: filed })
  expect(errors).toBeUndefined()
  id = data.createContribution.id
  // the moderation has asked something back: an answer of the member changes the contribution too
  await drizzleDb().update(contributionsTable).set({ status: 'IN_PROGRESS' }).where(theOne())
})

afterAll(async () => {
  await cleanDB()
  await AppDatabase.getInstance().destroy()
})

describe('a contribution that is confirmed while another request for it comes in', () => {
  it.each<[string, string, DocumentNode, () => object, string]>([
    [
      'a change by the member',
      BIBI,
      updateContribution,
      () => ({ ...filed, contributionId: id, memo: changedMemo }),
      "this contribution isn't unconfirmed!",
    ],
    [
      'a change by the moderation',
      PETER,
      adminUpdateContribution,
      () => ({ id, amount: '20', memo: changedMemo, creationDate: NOW }),
      "this contribution isn't unconfirmed!",
    ],
    [
      'a message of the member',
      BIBI,
      createContributionMessage,
      () => ({ contributionId: id, message: 'Es waren drei Beete.' }),
      "this contribution isn't unconfirmed!",
    ],
    [
      'a question of the moderation',
      PETER,
      adminCreateContributionMessage,
      () => ({ contributionId: id, message: 'Welche Beete?', messageType: 'DIALOG' }),
      "this contribution isn't unconfirmed!",
    ],
    [
      'its deletion by the member',
      BIBI,
      deleteContribution,
      () => ({ id }),
      'A confirmed contribution can not be deleted',
    ],
    [
      'its deletion by the moderation',
      PETER,
      adminDeleteContribution,
      () => ({ id }),
      'A confirmed contribution can not be deleted',
    ],
    ['its denial', PETER, denyContribution, () => ({ id }), 'Contribution not found'],
  ])('stays confirmed, and refuses %s', async (_name, email, mutation, variables, refusal) => {
    await signInAs(email)
    const { answer, found } = await sentMeanwhile(mutation, variables(), {
      confirmedAt: new Date(),
      confirmedBy: peter.id,
      status: 'CONFIRMED',
      transactionId: 4711,
    })
    expect(answer.errors?.[0].message).toContain(refusal)
    expect(found).toMatchObject({ confirmedBy: peter.id, transactionId: 4711 })
    expect(await stored()).toEqual(found)
    expect(await drizzleDb().select().from(contributionMessagesTable)).toEqual([])
  })
})

describe('a contribution that is changed while its confirmation comes in', () => {
  it('is booked as changed, and keeps the change', async () => {
    await signInAs(PETER)
    const { answer, found } = await sentMeanwhile(
      confirmContribution,
      { id },
      { memo: changedMemo, amount: GradidoUnit.fromString('30'), status: 'PENDING' },
    )
    expect(answer).toMatchObject({ data: { confirmContribution: true }, errors: undefined })

    const booked = await drizzleDb().select().from(transactionsTable)
    expect(booked).toMatchObject([{ memo: changedMemo, amount: found.amount }])
    expect(await stored()).toEqual({
      ...found,
      confirmedAt: expect.any(Date),
      confirmedBy: peter.id,
      status: 'CONFIRMED',
      transactionId: booked[0].id,
    })
  })

  // the lock goes with the refusal: held on, the request after it would wait for it in vain
  it('is free again where the confirmation is refused', async () => {
    await signInAs(PETER)
    await drizzleDb().update(contributionsTable).set({ userId: peter.id }).where(theOne())
    const refused = await mutate({ mutation: confirmContribution, variables: { id } })
    expect(refused.errors?.[0].message).toBe('Moderator can not confirm own contribution')
    await drizzleDb().transaction(async (tx) => {
      const rows = await tx
        .select()
        .from(contributionsTable)
        .where(theOne())
        .for('update', { noWait: true })
      expect(rows).toHaveLength(1)
    })
  })
})
