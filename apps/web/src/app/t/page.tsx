import { redirect } from 'next/navigation';

/** The landing page's clean URL (the token was removed from it): a reload goes to the menu. */
export default function CleanLanding(): never {
  redirect('/menu');
}
