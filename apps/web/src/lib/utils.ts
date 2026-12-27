import { clsx, type ClassValue } from "clsx"
import { twMerge } from "tailwind-merge"

export function cn(...inputs: ClassValue[]) {
  return twMerge(clsx(inputs))
}

export const withMember = <A>(set: ReadonlySet<A>, member: A, held: boolean): ReadonlySet<A> => {
  const next = new Set(set)
  if (held) next.add(member)
  else next.delete(member)
  return next
}
