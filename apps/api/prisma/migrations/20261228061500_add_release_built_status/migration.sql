-- Additive enum value for completed image build lifecycle state
ALTER TYPE "ReleaseStatus" ADD VALUE IF NOT EXISTS 'BUILT' AFTER 'BUILDING';
