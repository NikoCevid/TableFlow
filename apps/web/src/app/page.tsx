import { redirect } from 'next/navigation';

/** Staff start at their venues; the venues page sends them to sign in when needed. */
export default function Home(): never {
  redirect('/venues');
}
