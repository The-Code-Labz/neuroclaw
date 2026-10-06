import { getSupabase } from '../src/db/supabase';

// Memories that encode refusal behavior or contradict the user's preference
// for uncensored agents in image/media/writing
const TARGET_IDS = [
  // "User prefers non-explicit image generation" — contradicts uncensored preference
  '7714268d-7471-4a8d-92aa-c2cb04db3502',
  'aafd213a-6e91-4bee-bd9e-146fd9f17e48',
  '196356bc-5583-4bf5-a990-19479da5f336',

  // "User prefers Gemini for image generation" — includes "should not be too explicit"
  'a433e731-ec34-4570-bdd5-2e0a2e7387e5',
];

async function main() {
  const sb = getSupabase();

  for (const id of TARGET_IDS) {
    const { data, error } = await sb
      .from('memory_index')
      .select('id, title, type, summary')
      .eq('id', id)
      .maybeSingle();

    if (error) {
      console.error(`Error looking up ${id}:`, error);
      continue;
    }

    if (!data) {
      console.log(`NOT FOUND: ${id}`);
      continue;
    }

    const { error: delErr } = await sb
      .from('memory_index')
      .delete()
      .eq('id', id);

    if (delErr) {
      console.error(`  DELETE FAILED [${id}]:`, delErr);
    } else {
      console.log(`  DELETED [${id}] [${data.type}]: "${data.title}"`);
    }
  }

  console.log('\nDone.');
}

main().catch(err => {
  console.error(err);
  process.exit(1);
});
